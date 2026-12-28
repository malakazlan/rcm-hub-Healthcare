-- owner: rcm_owner_queue
-- migrate:up
-- How a step of a platform job ends, and how such a job ends that no step of it can end
-- (record 014 points 4, 6 and 7). They are for the platform's steps what queue.step_finish,
-- step_retry, step_fail, job_stop and job_settle are for those of the firms: what is said
-- there of the order of the locks and of the plans holds here. No role may call them yet:
-- they are for the workers and for the process that sweeps.
--
-- What differs is the scope. A step whose job names a firm ends in the scope of a platform job
-- of that firm, and one whose job names none where no scope is open. Which of the two it is
-- stands in the envelope, so it is asked when the envelope is held, and only whoever holds the
-- token is told. It is a check of the order in which the caller works and no proof: the token
-- proves whose the step is.

-- Finishes a step: its envelope goes. Answers "job_done" when it was the last of its job,
-- which then ends, and "finished" while another is left, one that failed among them; and
-- "gone" for a step that is another's, that was taken again, that has ended, that is a firm's
-- or that is not there, all with the same read.
CREATE FUNCTION queue.platform_step_finish(step uuid, token bytea) RETURNS text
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
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id INTO firm, job
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_finish.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- One end of a job after the other, each to its commit: the last one counts none left. A
  -- step that is being queued holds the job too, and is there when the count is made.
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.platform_job AS j WHERE j.id = job
     FOR NO KEY UPDATE;
  DELETE FROM queue.platform_step AS s WHERE s.id = platform_step_finish.step;
  IF NOT is_open THEN
    RETURN 'finished';
  END IF;
  IF EXISTS (SELECT FROM queue.platform_step AS s WHERE s.platform_job_id = job) THEN
    UPDATE identity.platform_job AS j SET state = 'running' WHERE j.id = job AND j.state = 'queued';
    RETURN 'finished';
  END IF;
  UPDATE identity.platform_job AS j SET state = 'done', finished_at = clock_timestamp() WHERE j.id = job;
  RETURN 'job_done';
END
$$;

-- Lets a step wait again, so many seconds from now and without a lease: "waits". When the
-- failure is counted and is the last that is allowed nothing changes and the answer is
-- "used_up": the caller has its failure handled and calls platform_step_fail, both in this
-- transaction. A counted failure ends the count of the crashes; any other takes back the crash
-- of its own take alone.
CREATE FUNCTION queue.platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) RETURNS text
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
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id, s.failures >= s.max_failures - 1 INTO firm, job, is_last
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_retry.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF counted AND is_last THEN
    RETURN 'used_up';
  END IF;

  -- Locks and writes the job only when this is the first end of a step of it.
  UPDATE identity.platform_job AS j SET state = 'running' WHERE j.id = job AND j.state = 'queued';
  UPDATE queue.platform_step AS s
     SET failures = s.failures + counted::integer,
         crashes = CASE WHEN counted THEN 0 ELSE greatest(s.crashes - 1, 0) END,
         lease_until = NULL, lease_hash = NULL,
         due_at = clock_timestamp() + make_interval(secs => wait_seconds)
   WHERE s.id = platform_step_retry.step;
  RETURN 'waits';
END
$$;

-- Fails a step for good, and with it its job and the steps of the job that wait: "failed".
-- The envelopes stay, each with its cause. Whether the failures are used up is not asked: an
-- error can be one that no second try mends. A step that another transaction holds is passed
-- over, and one whose queueing is committed while this waits for the job is not seen: both
-- stay ready in a job that has failed, open nothing ("ended"), and go by platform_job_drop or
-- when their crashes are used up.
CREATE FUNCTION queue.platform_step_fail(step uuid, token bytea) RETURNS text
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
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id INTO firm, job
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_fail.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The steps of the job are looked up by the job alone, and only then by what they are and in
  -- their order: asked for at once, they are looked for among the steps of everybody.
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.platform_step AS w WHERE w.platform_job_id = job))
             AND s.state = 'ready' AND s.id <> platform_step_fail.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  -- A job that has ended stays as it ended.
  UPDATE identity.platform_job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = job AND j.state IN ('queued', 'running');
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
         failures = s.max_failures, crashes = 0, lease_until = NULL, lease_hash = NULL
   WHERE s.id = platform_step_fail.step;
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'job_ended', failed_at = now(), lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (others);
  RETURN 'failed';
END
$$;

-- Removes a step whose job has ended, and what waits in that job: "removed". The opener says
-- "ended" for it and opens no scope, so it has no other end. The caller is believed in nothing
-- but the token: whether the job has ended is read here. While it has not, nothing changes and
-- the answer is "not_ended": nothing stops a platform job for a person's sake, for none started
-- it, and the step is taken again. That is read before anything but the step is held, so that
-- such a call keeps nobody from the job or from its other steps; and once more when the job is
-- held.
--
-- The steps that wait go as with queue.job_stop: those that failed stay, one that a
-- transaction holds is passed over, and one that is queued meanwhile finds the job ended.
CREATE FUNCTION queue.platform_job_drop(step uuid, token bytea) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  job uuid;
  is_open boolean;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step of an ended job is removed by its identifier and its token'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a step of an ended job is removed where no scope was opened'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step of an ended job is removed in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.platform_job_id INTO job
    FROM queue.platform_step AS s
   WHERE s.id = platform_job_drop.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  IF (SELECT j.state IN ('queued', 'running') FROM identity.platform_job AS j WHERE j.id = job) THEN
    RETURN 'not_ended';
  END IF;
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.platform_step AS w WHERE w.platform_job_id = job))
             AND s.state = 'ready' AND s.id <> platform_job_drop.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.platform_job AS j WHERE j.id = job
     FOR NO KEY UPDATE;
  IF is_open THEN
    RETURN 'not_ended';
  END IF;
  DELETE FROM queue.platform_step AS s WHERE s.id = ANY (array_append(others, platform_job_drop.step));
  RETURN 'removed';
END
$$;

-- Fails up to n platform jobs whose work cannot go on, and says how many: those that have not
-- ended, that have a step that failed and that have none that waits. It is queue.job_settle
-- for the platform: it asks for no scope, touches no step, passes over a job that somebody
-- holds and asks for the steps again when it has the job.
--
-- The one step that waits is asked for in the order of the key of a job's steps, which only
-- that index gives. The steps of a job name one firm or none, all the same: so the firm does
-- not choose among them, and stands in the order alone.
CREATE FUNCTION queue.platform_job_settle(n integer) RETURNS integer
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
    FROM (SELECT j.id FROM identity.platform_job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'ready'
                   ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.platform_job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.platform_step AS s
           WHERE s.platform_job_id = j.id AND s.state = 'ready'
           ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;
-- migrate:down
