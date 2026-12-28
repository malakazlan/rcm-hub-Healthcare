-- owner: rcm_owner_queue
-- migrate:up
-- How a job ends that no step of it can end: one whose steps open no scope any more, and one
-- whose step died with its workers (record 014 points 6 and 7). No role may call either yet:
-- they are for the workers and for the process that sweeps.

-- Stops the job of a step whose scope the opener refuses. The step has no scope and so no
-- other end; this is the one statement of its transaction. The caller is believed in nothing
-- but the token: why the job stops is read from the rows. Answers "stopped" when this call
-- ended the job; "removed" when the job had ended before, and only steps went; "not_stopped"
-- when the step would open now, and then nothing changes and the step is taken again; and
-- "gone" for whoever does not hold the step, whatever is wrong, with the same read.
--
-- The steps that wait go with the job, for nothing failed. One that is leased but that no
-- transaction holds goes too, and its worker is told "gone". A step that failed before stays.
-- So do two more: one that a transaction holds, which is passed over, and one whose queueing
-- is committed while this waits for the job, which is not seen. Each of them opens nothing
-- any more ("ended") and is removed by a stop of its own.
--
-- The locks: the envelopes, and then the job (record 055). Nothing is written before the
-- last of them is there, as for the ends of a step.
CREATE FUNCTION queue.job_stop(step uuid, token bytea) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  hash constant bytea := sha256(token);
  firm uuid;
  job uuid;
  cause text;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a job is stopped by the identifier and the token of a step'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a job is stopped where no scope was opened' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a job is stopped in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.job_id INTO firm, job
    FROM queue.step AS s
   WHERE s.id = job_stop.step AND s.lease_hash = hash AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- Asked twice: before the job is waited for, so that a step that would open waits for
  -- nobody, and when the job is held. The wait can be long: a right that is back since then,
  -- or a job that has ended, is judged as it is now.
  FOR reading IN 1..2 LOOP
    cause := platform.step_cause(step, hash);
    IF cause = 'opened' THEN
      RETURN 'not_stopped';
    ELSIF cause = 'gone' THEN
      RETURN 'gone';
    END IF;
    IF reading = 1 THEN
      -- The steps of the job are looked up by the job alone, and only then by what they are and
      -- in their order: asked for at once, they are looked for among the steps of everybody.
      SELECT array_agg(o.id) INTO others
        FROM (SELECT s.id FROM queue.step AS s
               WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.step AS w
                                        WHERE w.firm_id = firm AND w.job_id = job))
                 AND s.state = 'ready' AND s.id <> job_stop.step
               ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
      PERFORM FROM identity.job AS j WHERE j.firm_id = firm AND j.id = job FOR NO KEY UPDATE;
    END IF;
  END LOOP;

  DELETE FROM queue.step AS s WHERE s.id = ANY (array_append(others, job_stop.step));
  IF cause = 'ended' THEN
    RETURN 'removed';
  END IF;
  -- A cause that is not among these is none, and the table refuses a stopped job without one.
  UPDATE identity.job AS j
     SET state = 'stopped', finished_at = clock_timestamp(),
         end_cause = CASE cause WHEN 'person_stopped' THEN 'user_gone'
                                WHEN 'rights_gone' THEN 'right_gone'
                                WHEN 'firm_closed' THEN 'firm_closed' END
   WHERE j.firm_id = firm AND j.id = job;
  RETURN 'stopped';
END
$$;

-- Fails up to n jobs whose work cannot go on, and says how many: those that have not ended,
-- that have a step that failed and that have none that waits. The take and the sweep end a
-- step whose crashes are used up and leave its job as it is, for they hold steps only. A job
-- with a failed step and with one that waits is left too: what waits still runs, the end of
-- the last of it answers "finished" and not "job_done", and the next call here fails the job.
-- It asks for no scope and touches no step.
--
-- A job that somebody holds is passed over: whoever queues a step in it holds it to the
-- commit. A step can have been queued after this began to look and before it had the job, so
-- the steps are asked for again when it is held. That it has not ended the lock tests itself:
-- a job that changed since is judged as it has become.
--
-- The jobs that have not ended are read from their index in its order, and of each one step
-- that failed and one that waits. The one that waits is asked for in the order of the key of a
-- job's steps, which only that index gives: else, after one job had all the steps, it is
-- looked for among the steps of everybody.
CREATE FUNCTION queue.job_settle(n integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET enable_sort = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  jobs uuid[];
  settled integer;
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a settling is of 1 to 1000 jobs' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs are settled in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT array_agg(o.id) INTO jobs
    FROM (SELECT j.id FROM identity.job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
                   ORDER BY s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.step AS s
           WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
           ORDER BY s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;
-- migrate:down
