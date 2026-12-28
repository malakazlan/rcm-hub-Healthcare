-- owner: rcm_owner_queue
-- migrate:up
-- The three functions by which a job or a step comes to be (record 014 point 2). A step
-- opens a scope without a person's session, so these are where one user could open work in
-- the name of another. Each takes from its caller what the caller may choose: a purpose,
-- practices, a kind of step, a subject and a time. The firm and the person are of the
-- scope; the class, the child program and the numbers of tries are of the kind. The owner
-- sees the rows of every firm: the conditions below are the wall.

-- What a step is found by in its job. Each part goes in with its length, so that no two
-- steps give the same bytes; none of the parts can be guessed, so it is a plain hash.
CREATE FUNCTION queue.step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone)
  RETURNS bytea
  LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp
  RETURN sha256(
    int4send(octet_length(convert_to(step_kind, 'UTF8'))) || convert_to(step_kind, 'UTF8')
    || int4send(octet_length(convert_to(subject_kind, 'UTF8'))) || convert_to(subject_kind, 'UTF8')
    || int4send(octet_length(uuid_send(subject_id))) || uuid_send(subject_id)
    || int4send(octet_length(timestamptz_send(due_at))) || timestamptz_send(due_at));

-- Whether a step can be queued as it is asked for: a kind of this side whose purpose is that
-- of its job, a subject of the right form, and a time within a year. Never empty.
CREATE FUNCTION queue.step_is_right(
  side text, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint
) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  RETURN coalesce(
    subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'
    AND subject_id IS NOT NULL
    AND due_at >= '2000-01-01 00:00:00+00'::timestamp with time zone
    AND due_at <= now() + '1 year'::interval
    AND priority BETWEEN 0 AND 9
    AND EXISTS (SELECT FROM queue.step_kind AS k
                 WHERE k.code = step_is_right.step_kind AND k.of = side AND k.purpose_from = 'job'),
    false);

-- Adds a step to a job of a firm, once the caller has tested both, and says "queued". When
-- the job has the step already nothing is written, and it says whether that one has failed,
-- which waits for a person, or is "there": it waits, or runs, or has just ended. Another
-- transaction that queues the same step is waited for.
CREATE FUNCTION queue.step_add(
  firm uuid, job uuid, step_kind text, subject_kind text, subject_id uuid,
  due_at timestamp with time zone, priority smallint
) RETURNS text
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  key constant bytea := queue.step_key(step_kind, subject_kind, subject_id, due_at);
BEGIN
  INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                          priority, due_at, crashes, failures, max_crashes, max_failures, state)
  SELECT step_add.firm, step_add.job, k.class, k.runtime, k.code, step_add.subject_kind, step_add.subject_id,
         key, step_add.priority, step_add.due_at, 0, 0, k.max_crashes, k.max_failures, 'ready'
    FROM queue.step_kind AS k
   WHERE k.code = step_add.step_kind
  ON CONFLICT ON CONSTRAINT step_key_of_job DO NOTHING;
  IF FOUND THEN
    RETURN 'queued';
  END IF;
  RETURN CASE WHEN EXISTS (SELECT FROM queue.step AS s
                            WHERE s.firm_id = step_add.firm AND s.job_id = step_add.job
                              AND s.step_key = key AND s.state = 'failed')
              THEN 'failed' ELSE 'there' END;
END
$$;

-- A person opens a job with its first step. The first test that fails gives the answer.
CREATE FUNCTION queue.job_open(
  purpose text, all_practices boolean, practices uuid[],
  step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint
) RETURNS TABLE (answer text, job uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
  asked record;
  listed integer;
BEGIN
  -- A person of a firm, by their own act: no operator, no job, no agent in the name of a
  -- person, and nobody without a scope.
  IF platform.scope_kind() IS DISTINCT FROM 'staff' OR platform.scope_origin() IS DISTINCT FROM 'person'
     OR firm IS NULL OR person IS NULL THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  -- One of the permissions is enough, as everywhere. An operation that asks for none is not
  -- open here: work in the background is never everybody's. An operation that is not there
  -- looks like one without the right to it.
  SELECT o.proof, o.second_person INTO asked
    FROM platform.operation AS o
   WHERE o.name = job_open.purpose
     AND EXISTS (SELECT FROM unnest(o.permissions) AS needed (code) WHERE platform.scope_has(needed.code));
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  -- A proof or a second person is not tested here yet, so what asks for one is not opened;
  -- and neither is what does not say.
  IF asked.proof IS DISTINCT FROM 'none' OR asked.second_person IS DISTINCT FROM 'none' THEN
    RETURN QUERY SELECT 'not_yet', NULL::uuid;
    RETURN;
  END IF;
  -- All, for a scope of all and with no name beside it; or 1 to 500 names, each once and each
  -- one that the scope holds. A scope of all holds the practices of its firm.
  listed := cardinality(practices);
  IF (CASE
        WHEN all_practices THEN listed = 0 AND platform.scope_all()
        ELSE NOT all_practices AND listed BETWEEN 1 AND 500
             AND listed = (SELECT count(DISTINCT named.id) FROM unnest(practices) AS named (id))
             AND CASE
                   WHEN platform.scope_all() THEN listed = (
                     SELECT count(*) FROM identity.practice AS p
                      WHERE p.firm_id = firm AND p.id = ANY (practices))
                   ELSE practices <@ platform.scope_practices()
                 END
      END) IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  IF NOT queue.step_is_right('firm', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;

  -- A job begins with practices that are not known; they are added, and then they are known.
  INSERT INTO identity.job AS j (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
  VALUES (firm, person, job_open.purpose, job_open.all_practices, 0, false, 'queued')
  RETURNING j.id INTO STRICT job;
  INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
  SELECT firm, job, named.id FROM unnest(practices) AS named (id) ORDER BY named.id;
  UPDATE identity.job AS j SET practices_resolved = true, practice_count = listed
   WHERE j.firm_id = firm AND j.id = job;
  PERFORM queue.step_add(firm, job, step_kind, subject_kind, subject_id, due_at, priority);
  answer := 'opened';
  RETURN NEXT;
END
$$;

-- A person queues one more step in a job that this person started. A job of another firm or
-- of a colleague, one that has ended and one that is not there have one answer, and the
-- same reads before it.
CREATE FUNCTION queue.enqueue(
  job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint
) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'staff' OR platform.scope_origin() IS DISTINCT FROM 'person'
     OR firm IS NULL OR person IS NULL THEN
    RETURN 'not_allowed';
  END IF;
  -- Shared: whoever ends the job waits for the step, or this waits and finds the job ended.
  PERFORM FROM identity.job AS j
    WHERE j.firm_id = firm AND j.id = enqueue.job AND j.started_by = person
      AND j.state IN ('queued', 'running')
      FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'not_allowed';
  ELSIF NOT queue.step_is_right('firm', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN 'bad_step';
  END IF;
  RETURN queue.step_add(firm, job, step_kind, subject_kind, subject_id, due_at, priority);
END
$$;

-- The platform queues a step of a run, and opens the run when its name is new. No scope is
-- asked: whoever may call this works for every firm, and no role that logs in may.
CREATE FUNCTION queue.enqueue_platform(
  purpose text, run text, concerned_firm uuid, recurring boolean,
  step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint
) RETURNS TABLE (answer text, job uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  named bytea;
  key bytea;
  held record;
BEGIN
  IF purpose IS NULL OR recurring IS NULL OR (length(run) BETWEEN 1 AND 200) IS NOT TRUE
     OR NOT queue.step_is_right('platform', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;
  named := sha256(
    int4send(octet_length(convert_to(purpose, 'UTF8'))) || convert_to(purpose, 'UTF8')
    || int4send(octet_length(convert_to(run, 'UTF8'))) || convert_to(run, 'UTF8'));
  INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
  VALUES (enqueue_platform.purpose, named, concerned_firm, 'queued', enqueue_platform.recurring)
  ON CONFLICT (run_key) DO NOTHING;
  -- Shared, as the job of a firm: a run does not end between this and its step.
  SELECT j.id, j.concerned_firm_id, j.state INTO STRICT held
    FROM identity.platform_job AS j WHERE j.run_key = named
     FOR SHARE;
  -- The step would be of the firm of the run, and not of the one that is named.
  IF held.concerned_firm_id IS DISTINCT FROM concerned_firm THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;
  job := held.id;
  IF held.state NOT IN ('queued', 'running') THEN
    answer := 'ended';
    RETURN NEXT;
    RETURN;
  END IF;
  key := queue.step_key(step_kind, subject_kind, subject_id, due_at);
  INSERT INTO queue.platform_step (firm_id, platform_job_id, class, runtime, step_kind, subject_kind, subject_id,
                                   step_key, priority, due_at, crashes, failures, max_crashes, max_failures, state)
  SELECT held.concerned_firm_id, held.id, k.class, k.runtime, k.code,
         enqueue_platform.subject_kind, enqueue_platform.subject_id,
         key, enqueue_platform.priority, enqueue_platform.due_at, 0, 0, k.max_crashes, k.max_failures, 'ready'
    FROM queue.step_kind AS k
   WHERE k.code = enqueue_platform.step_kind
  ON CONFLICT ON CONSTRAINT platform_step_key_of_job DO NOTHING;
  answer := CASE
    WHEN FOUND THEN 'queued'
    WHEN EXISTS (SELECT FROM queue.platform_step AS s
                  WHERE s.platform_job_id = held.id AND s.step_key = key AND s.state = 'failed') THEN 'failed'
    ELSE 'there'
  END;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  queue.job_open(text, boolean, uuid[], text, text, uuid, timestamp with time zone, smallint),
  queue.enqueue(uuid, text, text, uuid, timestamp with time zone, smallint)
  TO rcm_application;
-- migrate:down
