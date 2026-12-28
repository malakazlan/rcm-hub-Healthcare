-- owner: rcm_owner_scope
-- migrate:up
-- The opener of a platform step (record 014 point 4). As that of a firm's step it takes the
-- step and the raw token of its lease and nothing else, and is the first statement of every
-- transaction of the step; what is said there of the order of the reads and of the lock holds
-- here. No person started a run of the platform, so none is asked for.
--
-- A run that names a firm gets a scope of that firm: "opened". It is of nobody, of every
-- practice and without a permission, and the purpose of the run is in its head: what it may
-- touch is for the policies that ask for the kind and the purpose. The state of the firm
-- refuses nothing, for a run may be the one that takes a closed firm away: it is told.
-- A run that names no firm gets no scope, for there is none without a firm: "held". It works
-- through functions that ask for none.
--
-- The table of steps is empty at one moment and long at the next: a plan that a session made
-- for the empty one reads all of the long one. So each call plans anew, and by the index.
-- Nobody may execute it until the logins of the jobs exist.
CREATE FUNCTION platform.scope_begin_platform_step(step uuid, token bytea) RETURNS TABLE (
  answer text, step_id uuid, job_id uuid, kind text, subject_kind text, subject_id uuid,
  purpose text, firm_id uuid, firm_state text, restricted_administration boolean
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
-- A name without its owner is the column's, so what is handed over and what is kept here are
-- written with theirs.
#variable_conflict use_column
<<opener>>
DECLARE
  hash constant bytea := sha256(scope_begin_platform_step.token);
  envelope record;
  found_now record;
  found_before record;
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- By the token alone, whether its time is over or not. The length is asked after the read,
  -- which is so the same for whatever is wrong.
  SELECT s.id, s.firm_id, s.platform_job_id, s.step_kind, s.subject_kind, s.subject_id
    INTO opener.envelope
    FROM queue.platform_step AS s
   WHERE s.id = scope_begin_platform_step.step AND s.lease_hash = opener.hash AND s.state = 'ready';
  IF NOT FOUND OR octet_length(scope_begin_platform_step.token) <> 32 THEN
    answer := 'gone';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Read twice, before the step is held and after it: the wait for the step can be long.
  FOR reading IN 1..2 LOOP
    -- One statement, so that both rows are of one moment. The step and its job name the same
    -- firm, or both none: the reference holds it, and it is asked here all the same.
    SELECT j.state IN ('queued', 'running') AS is_open, j.purpose,
           j.concerned_firm_id IS NOT NULL AS names_firm,
           f.id AS firm_id, f.state AS firm_state, f.restricted_administration
      INTO opener.found_now
      FROM identity.platform_job AS j
      LEFT JOIN identity.firm AS f ON f.id = j.concerned_firm_id
     WHERE j.id = opener.envelope.platform_job_id
       AND j.concerned_firm_id IS NOT DISTINCT FROM opener.envelope.firm_id;

    answer := CASE
      WHEN NOT FOUND THEN 'gone'
      WHEN found_now.is_open IS NOT TRUE THEN 'ended'
      WHEN NOT found_now.names_firm THEN 'held'
      WHEN found_now.firm_id IS NULL THEN 'gone'
      ELSE 'opened'
    END;

    IF reading = 2 AND envelope.firm_id IS NOT NULL AND opener.found_now IS DISTINCT FROM opener.found_before THEN
      -- A scope is written that is not of now, and none can be written again: the error takes
      -- it away.
      RAISE EXCEPTION 'the job or the firm changed while the step was waited for: end the transaction'
        USING ERRCODE = 'serialization_failure';
    END IF;
    -- Without a firm the second reading is the answer, whatever the first one was. The step
    -- then stays held to the end of the transaction, which its caller ends.
    IF answer NOT IN ('opened', 'held') THEN
      RETURN NEXT;
      RETURN;
    END IF;
    EXIT WHEN reading = 2;

    IF answer = 'opened' THEN
      -- The scope first and the lock after it: a lock gives the transaction its identifier,
      -- and the writer refuses a transaction that has one.
      PERFORM platform.scope_write(found_now.firm_id, NULL, 'platform', 'platform', true, '{}', '{}',
        found_now.purpose);
      IF queue.platform_step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
        RAISE EXCEPTION 'the step changed while its scope was opened: end the transaction'
          USING ERRCODE = 'serialization_failure';
      END IF;
    ELSIF queue.platform_step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
      -- No scope is written that would have to be taken away. But a row is locked before it is
      -- judged as it has become: who waited here for a step that another holds by now has its
      -- lock all the same, and an identifier. The next holder's opener waits until this
      -- transaction ends, so whoever is told "gone" ends it.
      answer := 'gone';
      RETURN NEXT;
      RETURN;
    END IF;
    found_before := found_now;
  END LOOP;

  step_id := envelope.id;
  job_id := envelope.platform_job_id;
  kind := envelope.step_kind;
  subject_kind := envelope.subject_kind;
  subject_id := envelope.subject_id;
  purpose := found_now.purpose;
  firm_id := found_now.firm_id;
  firm_state := found_now.firm_state;
  restricted_administration := found_now.restricted_administration;
  RETURN NEXT;
END
$$;
-- migrate:down
