-- owner: rcm_owner_scope
-- migrate:up
-- The opener of a firm's step (record 014 point 4). The runner hands it the step and the raw
-- token of its lease, and nothing else: whose the work is, for what and for which practices
-- comes from the job, which never changes, and what the person may do comes from the rows.
-- What the scope says is true at the moment after the step is held; a change that is
-- committed after that is seen by the next transaction, for this is the first statement of
-- every transaction of a step. Every answer but
-- "opened" stands alone, and every answer but "gone" is told only to who holds the token.
-- Nobody may execute it until the logins of the jobs exist.
CREATE FUNCTION platform.scope_begin_step(step uuid, token bytea) RETURNS TABLE (
  answer text, step_id uuid, job_id uuid, kind text, subject_kind text, subject_id uuid,
  purpose text, account_id uuid, firm_id uuid, firm_state text,
  restricted_administration boolean, every_practice boolean, practices uuid[], permissions text[], marks text[]
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- As in the staff opener: a name without its owner is the column's, so what is handed over
-- and what is kept here are written with theirs.
#variable_conflict use_column
<<opener>>
DECLARE
  hash constant bytea := sha256(scope_begin_step.token);
  envelope record;
  found_now record;
  found_before record;
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- The rows are read as they are now, and not as they were at the first statement of a
  -- transaction of another level: there a person who was stopped since would still open.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- By the token alone, whether its time is over or not: until the step is taken again the
  -- lease is its holder's. The length is asked after the read, which is so the same for
  -- whatever is wrong.
  SELECT s.id, s.firm_id, s.job_id, s.step_kind, s.purpose, s.subject_kind, s.subject_id
    INTO opener.envelope
    FROM queue.step AS s
   WHERE s.id = scope_begin_step.step AND s.lease_hash = opener.hash AND s.state = 'ready';
  IF NOT FOUND OR octet_length(scope_begin_step.token) <> 32 THEN
    answer := 'gone';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Read twice, before the step is held and after it: the wait for the step can be long, and
  -- the scope has to be written before it (see below).
  FOR reading IN 1..2 LOOP
    -- One statement, so that every row is of one moment. The rights are read as the staff
    -- opener reads them; its conditions stand here a second time.
    SELECT j.state IN ('queued', 'running') AS is_open,
           f.id AS firm_id, f.state AS firm_state, f.restricted_administration,
           a.id AS account_id, a.kind = 'firm_user' AND a.state = 'active' AS works,
           j.all_practices,
           j.practices_resolved AND CASE WHEN j.all_practices THEN assigned.everywhere
                                         ELSE named.kept = j.practice_count AND named.lost = 0 END AS has_rights,
           CASE WHEN j.all_practices THEN '{}' ELSE named.ids END AS practices,
           held.names, held.marks,
           (SELECT CASE k.purpose_from WHEN 'job' THEN j.purpose WHEN 'step' THEN opener.envelope.purpose END
              FROM queue.step_kind AS k WHERE k.code = opener.envelope.step_kind) AS purpose
      INTO opener.found_now
      FROM identity.job AS j
      JOIN identity.firm AS f ON f.id = j.firm_id
      JOIN identity.account AS a ON a.firm_id = j.firm_id AND a.id = j.started_by
     CROSS JOIN LATERAL (
       SELECT EXISTS (SELECT FROM identity.practice_assignment AS p
                       WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                         AND p.state = 'in_force' AND p.all_practices) AS everywhere
     ) AS assigned
     CROSS JOIN LATERAL (
       -- An assignment stays when its practice is archived, so the practice is asked too.
       SELECT coalesce(array_agg(n.practice_id ORDER BY n.practice_id), '{}') AS ids,
              count(*) AS kept,
              count(*) FILTER (WHERE NOT (
                EXISTS (SELECT FROM identity.practice AS c
                         WHERE c.firm_id = n.firm_id AND c.id = n.practice_id
                           AND c.state IN ('setup', 'active'))
                AND (assigned.everywhere
                     OR EXISTS (SELECT FROM identity.practice_assignment AS p
                                 WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                                   AND p.state = 'in_force' AND p.practice_id = n.practice_id))
              )) AS lost
         FROM identity.job_practice AS n
        WHERE n.firm_id = j.firm_id AND n.job_id = j.id
     ) AS named
     CROSS JOIN LATERAL (
       SELECT coalesce(array_agg(pair.name ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS names,
              coalesce(array_agg(pair.scope_mark ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS marks
         FROM (SELECT DISTINCT p.name, rp.scope_mark
                 FROM identity.role_grant AS g
                 JOIN identity.role AS r ON r.code = g.role_code AND r.state = 'in_force'
                 JOIN identity.role_permission AS rp ON rp.role_id = r.id
                 JOIN identity.permission AS p ON p.id = rp.permission_id AND p.state = 'in_force'
                WHERE g.firm_id = a.firm_id AND g.account_id = a.id AND g.state = 'in_force') AS pair
     ) AS held
     WHERE j.firm_id = opener.envelope.firm_id AND j.id = opener.envelope.job_id;

    IF reading = 2 THEN
      -- Anything else than before, be it a right more, and the scope is not that of now. It is
      -- written and cannot be written again: the error takes it away.
      IF opener.found_now IS DISTINCT FROM opener.found_before THEN
        RAISE EXCEPTION 'the job, the firm or the rights changed while the step was waited for: end the transaction'
          USING ERRCODE = 'serialization_failure';
      END IF;
      EXIT;
    END IF;

    -- A step without its job, or a job without its person, is one the references refuse.
    answer := CASE
      WHEN NOT FOUND THEN 'gone'
      WHEN found_now.is_open IS NOT TRUE THEN 'ended'
      WHEN found_now.firm_state = 'closed' THEN 'firm_closed'
      WHEN found_now.works IS NOT TRUE THEN 'person_stopped'
      WHEN found_now.has_rights IS NOT TRUE THEN 'rights_gone'
      ELSE 'opened'
    END;
    IF answer <> 'opened' THEN
      RETURN NEXT;
      RETURN;
    END IF;

    -- The scope first and the lock after it: a lock gives the transaction its identifier, and
    -- the writer refuses a transaction that has one. The step can have changed since it was
    -- read, and then the scope that is written must not be used: the error takes it away.
    PERFORM platform.scope_write(found_now.firm_id, found_now.account_id, 'job', 'person',
      found_now.all_practices, found_now.practices, found_now.names, found_now.purpose);
    IF queue.step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
      RAISE EXCEPTION 'the step changed while its scope was opened: end the transaction'
        USING ERRCODE = 'serialization_failure';
    END IF;
    found_before := found_now;
  END LOOP;

  step_id := envelope.id;
  job_id := envelope.job_id;
  kind := envelope.step_kind;
  subject_kind := envelope.subject_kind;
  subject_id := envelope.subject_id;
  purpose := found_now.purpose;
  account_id := found_now.account_id;
  firm_id := found_now.firm_id;
  firm_state := found_now.firm_state;
  restricted_administration := found_now.restricted_administration;
  every_practice := found_now.all_practices;
  practices := found_now.practices;
  permissions := found_now.names;
  marks := found_now.marks;
  RETURN NEXT;
END
$$;
-- migrate:down
