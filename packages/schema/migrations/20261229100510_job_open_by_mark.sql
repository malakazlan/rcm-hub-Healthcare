-- owner: rcm_owner_queue
-- migrate:up
-- A person opens a job as far as a permission of its operation reaches (LD 213): it was asked
-- only whether one is held, so one who holds it for assigned practices could open a job of all
-- practices. All else is as it was, and so are the arguments, the owner, the rights and the
-- words of the answers.
CREATE OR REPLACE FUNCTION queue.job_open(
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
  -- looks like one without the right to it. The one permission reaches every practice of the
  -- job, or the firm for a job of all of them; a list that is refused below is asked about as
  -- the firm, so that no more than 500 practices are ever asked about here.
  SELECT o.proof, o.second_person INTO asked
    FROM platform.operation AS o
   WHERE o.name = job_open.purpose
     AND EXISTS (SELECT FROM unnest(o.permissions) AS needed (code)
                  WHERE platform.scope_reaches(needed.code, NULL)
                     OR (NOT all_practices AND cardinality(practices) BETWEEN 1 AND 500
                         AND NOT EXISTS (SELECT FROM unnest(practices) AS named (id)
                                          WHERE platform.scope_reaches(needed.code, named.id) IS NOT TRUE)));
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
-- migrate:down
