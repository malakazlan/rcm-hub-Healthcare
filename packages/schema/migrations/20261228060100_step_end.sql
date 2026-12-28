-- owner: rcm_owner_queue
-- migrate:up
-- The three ways in which a step of a firm's job ends (record 014 points 4 and 7): it is
-- finished and goes, it goes back to wait, or it has failed for good. Each is the last
-- statement of a transaction of the step, whose scope the opener has written, so that the
-- effect and the end are kept together or not at all. The token of the lease proves whose
-- the step is; that the opener held the step is no proof, for a savepoint can take the hold
-- away and leave the scope. No role may call them yet: they are for the workers.
--
-- What all three ask first, in this order: arguments of their form; the scope of a job, asked
-- before any step is read; and a transaction that reads what is committed, for an older view
-- would miss a step that was queued since and end its job without it. Then they answer
-- "gone" for a step that is another's, that was taken again, that has ended or that is not
-- there, all with the same read.
--
-- The locks: the envelope, and then the job (record 055). Nothing is written before the last
-- of them is there: whoever queues a step holds the job and waits for a written step of the
-- same key, and would so wait for an end that waits for the job.
--
-- The table of steps is empty at one moment and long at the next: a plan that a session made
-- for the empty one looks for one step among all of its firm. So each call plans anew.

-- Finishes a step: its envelope goes. Answers "job_done" when it was the last of its job,
-- which then ends, and "finished" while another is left, one that failed among them.
CREATE FUNCTION queue.step_finish(step uuid, token bytea) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  firm uuid;
  job uuid;
  is_open boolean;
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id INTO job
    FROM queue.step AS s
   WHERE s.id = step_finish.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- One end of a job after the other, each to its commit: the last one counts none left. A
  -- step that is being queued holds the job too, and is there when the count is made.
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.job AS j WHERE j.firm_id = firm AND j.id = job
     FOR NO KEY UPDATE;
  DELETE FROM queue.step AS s WHERE s.id = step_finish.step;
  IF NOT is_open THEN
    RETURN 'finished';
  END IF;
  IF EXISTS (SELECT FROM queue.step AS s WHERE s.firm_id = firm AND s.job_id = job) THEN
    UPDATE identity.job AS j SET state = 'running'
     WHERE j.firm_id = firm AND j.id = job AND j.state = 'queued';
    RETURN 'finished';
  END IF;
  UPDATE identity.job AS j SET state = 'done', finished_at = clock_timestamp()
   WHERE j.firm_id = firm AND j.id = job;
  RETURN 'job_done';
END
$$;

-- Lets a step wait again, so many seconds from now and without a lease: "waits". A failure is
-- counted, and one that is not the step's own, as a lock that came too late, is not: how
-- often that may be is for the caller. When the failure is the last that is allowed nothing
-- changes and the answer is "used_up": the caller has its failure handled and calls step_fail,
-- both in this transaction. A failure that is counted has a limit of its own, and the crashes
-- start again from none. One that is not counted takes back the crash of its own take alone:
-- else a step that kills its worker again and again would never use its crashes up.
CREATE FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  firm uuid;
  job uuid;
  is_last boolean;
BEGIN
  IF step IS NULL OR token IS NULL OR (wait_seconds BETWEEN 0 AND 86400) IS NOT TRUE OR counted IS NULL THEN
    RAISE EXCEPTION 'a step goes back by its identifier and its token, for 0 to 86400 seconds, counted or not'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id, s.failures >= s.max_failures - 1 INTO job, is_last
    FROM queue.step AS s
   WHERE s.id = step_retry.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF counted AND is_last THEN
    RETURN 'used_up';
  END IF;

  -- Locks and writes the job only when this is the first end of a step of it.
  UPDATE identity.job AS j SET state = 'running'
   WHERE j.firm_id = firm AND j.id = job AND j.state = 'queued';
  UPDATE queue.step AS s
     SET failures = s.failures + counted::integer,
         crashes = CASE WHEN counted THEN 0 ELSE greatest(s.crashes - 1, 0) END,
         lease_until = NULL, lease_hash = NULL,
         due_at = clock_timestamp() + make_interval(secs => wait_seconds)
   WHERE s.id = step_retry.step;
  RETURN 'waits';
END
$$;

-- Fails a step for good, and with it its job and the steps of the job that wait: "failed".
-- The envelopes stay, each with its cause. Whether the failures are used up is not asked: an
-- error can be one that no second try mends.
--
-- Of the other steps, two kinds can surprise. One that a transaction holds is passed over, and
-- one whose queueing is committed while this waits for the job is not seen: both stay ready in
-- a job that has failed, open nothing ("ended"), and go when the job is stopped or when their
-- crashes are used up. And one that is leased but that no transaction holds, as while its
-- worker waits for a call to the outside, is failed and loses its lease: its worker is told
-- "gone", by the extension and by the opener, and cannot tell that from a step that another
-- has taken.
CREATE FUNCTION queue.step_fail(step uuid, token bytea) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  firm uuid;
  job uuid;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id INTO job
    FROM queue.step AS s
   WHERE s.id = step_fail.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- The steps of the job are looked up by the job alone, and only then by what they are and in
  -- their order: asked for at once, they are looked for among the steps of everybody.
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.step AS w
                                    WHERE w.firm_id = firm AND w.job_id = job))
             AND s.state = 'ready' AND s.id <> step_fail.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  -- A job that has ended keeps its state and its cause.
  UPDATE identity.job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.firm_id = firm AND j.id = job AND j.state IN ('queued', 'running');
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
         failures = s.max_failures, crashes = 0, lease_until = NULL, lease_hash = NULL
   WHERE s.id = step_fail.step;
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'job_ended', failed_at = now(), lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (others);
  RETURN 'failed';
END
$$;
-- migrate:down
