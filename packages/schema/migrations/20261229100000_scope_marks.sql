-- owner: rcm_owner_scope
-- migrate:up
-- The scope carries how far a permission reaches (LD 213). A role gives a permission with a mark,
-- and the scope held the names alone: whoever asked whether a permission is held was told yes
-- also where its mark does not reach. Beside the list of all names stand two more, inside the
-- signature: the permissions held for the whole firm, and those held for assigned practices.
--
-- One file, so that at no moment one of these functions writes what another cannot read. The
-- format of the head has a new version: a head of the old one is no scope.

-- The one verification. It answers the head when the carrier of this transaction is a
-- scope that was signed for it, and null for everything else; null denies.
CREATE OR REPLACE FUNCTION platform.scope_checked() RETURNS bytea
  LANGUAGE plpgsql STABLE PARALLEL RESTRICTED SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  carried constant text := current_setting('rcm.scope_head', true);
  practices constant text := current_setting('rcm.scope_practices', true);
  permissions constant text := current_setting('rcm.scope_permissions', true);
  of_firm constant text := current_setting('rcm.scope_permissions_firm', true);
  of_assigned constant text := current_setting('rcm.scope_permissions_assigned', true);
  raw bytea;
  head bytea;
  size integer;
BEGIN
  -- A head of 206 to 269 bytes and a signature of 32, in lower-case hex. (A pattern that
  -- counts the digits itself costs half a millisecond a call.) These tests keep what
  -- follows from raising an error; what decides is the signature.
  IF carried IS NULL OR practices IS NULL OR permissions IS NULL
     OR of_firm IS NULL OR of_assigned IS NULL
     OR length(carried) NOT BETWEEN 476 AND 602 OR length(carried) % 2 = 1
     OR carried !~ '^[0-9a-f]+$' THEN
    RETURN NULL;
  END IF;
  raw := decode(carried, 'hex');
  size := octet_length(raw) - 32;
  head := substring(raw FROM 1 FOR size);
  -- The label and the version of the format first: a value signed for another use is no
  -- scope. The last field says how long it is, and the head ends where it says.
  IF substring(head FROM 1 FOR 6) <> decode('73636f706502', 'hex') OR get_byte(head, 205) <> size - 206 THEN
    RETURN NULL;
  END IF;
  -- The signature: under the present key, or under the one before it while the present
  -- one is younger than an hour. The two sides are compared through a hash, so that the
  -- time of the comparison says nothing about how many bytes of a guess were right.
  IF NOT EXISTS (
    SELECT
      FROM (SELECT k.inner_pad, k.outer_pad,
                   row_number() OVER newest_first AS place,
                   first_value(k.made_at) OVER newest_first AS present_since
              FROM platform.scope_key AS k
            WINDOW newest_first AS (ORDER BY k.made_at DESC, k.id DESC)) AS signing
     WHERE (signing.place = 1
            OR (signing.place = 2 AND signing.present_since > now() - interval '1 hour'))
       AND sha256(sha256(signing.outer_pad || sha256(signing.inner_pad || head)))
           = sha256(substring(raw FROM size + 1))
  ) THEN
    RETURN NULL;
  END IF;
  -- This backend, the start of this transaction and its identifier. A transaction that
  -- has no identifier reads nothing: the writer gives it one.
  IF substring(head FROM 42 FOR 20) IS DISTINCT FROM
     int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id_if_assigned())
  THEN
    RETURN NULL;
  END IF;
  -- The four lists beside the head are the signed ones.
  IF substring(head FROM 62 FOR 144) <> platform.scope_list(practices) || platform.scope_list(permissions)
                                        || platform.scope_list(of_firm) || platform.scope_list(of_assigned) THEN
    RETURN NULL;
  END IF;
  RETURN head;
END
$$;

CREATE OR REPLACE FUNCTION platform.scope_purpose() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN convert_from(substring(platform.scope_checked() FROM 207), 'UTF8');


-- Whether the permission is held for this practice, or without one for the firm as a whole. As
-- authorize has it: the mark of the firm reaches everything, that of assigned practices reaches
-- those the scope holds and never the firm, and any other mark reaches nothing. Null without a
-- scope. A scope of every practice holds no list to compare with, so any practice is reached:
-- whoever asks compares the firm of the row, as beside scope_all().
-- It is asked row by row, so it verifies once and reads what the verification covered; OFFSET 0
-- keeps PostgreSQL from writing the call into each place that reads the head.
CREATE FUNCTION platform.scope_reaches(code text, practice uuid) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN (
    SELECT CASE WHEN checked.head IS NOT NULL THEN coalesce(
             code = ANY (string_to_array(current_setting('rcm.scope_permissions_firm', true), ','))
             OR (practice IS NOT NULL
                 AND code = ANY (string_to_array(current_setting('rcm.scope_permissions_assigned', true), ','))
                 AND (get_byte(checked.head, 40) = 1
                      OR practice::text = ANY (string_to_array(current_setting('rcm.scope_practices', true), ',')))),
             false) END
      FROM (SELECT platform.scope_checked() AS head OFFSET 0) AS checked);
GRANT EXECUTE ON FUNCTION platform.scope_reaches(text, uuid)
  TO rcm_application, rcm_emergency, rcm_job_interactive, rcm_job_normal, rcm_job_bulk,
     rcm_owner_queue, rcm_owner_files;

-- The one writer. An opener calls it as its last step, with what it derived from a token.
-- It refuses a transaction that has its identifier already, and then gives it one: that is
-- "once", and nothing a caller does takes an identifier away (record 002, point 4). The mark at
-- each place of `marks` is that of the permission at the same place.
CREATE FUNCTION platform.scope_write(
  firm uuid, account uuid, kind text, origin text, every_practice boolean,
  practices uuid[], permissions text[], marks text[], purpose text
) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  nobody constant uuid := '00000000-0000-0000-0000-000000000000';
  kind_code constant integer :=
    array_position(ARRAY['staff', 'portal', 'operator', 'job', 'platform', 'link'], kind);
  origin_code constant integer :=
    array_position(ARRAY['person', 'agent', 'import', 'rule_run', 'platform'], origin);
  practice_list text;
  permission_list text;
  firm_list text;
  assigned_list text;
  present record;
  head bytea;
BEGIN
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is written once in a transaction, before anything else is written'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF firm IS NULL OR firm = nobody OR account = nobody OR kind_code IS NULL OR origin_code IS NULL
     OR every_practice IS NULL OR practices IS NULL OR permissions IS NULL OR marks IS NULL OR purpose IS NULL
     OR array_position(practices, NULL) IS NOT NULL
     -- The two lists are read side by side: where one is the longer, the other gives null.
     OR EXISTS (SELECT FROM unnest(permissions, marks) AS held (code, mark)
                 WHERE held.code IS NULL OR held.mark IS NULL OR held.code !~ '^[a-z][a-z0-9_.]*$')
     OR purpose !~ '^[a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'a scope cannot be written from these values'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k.inner_pad, k.outer_pad INTO present
    FROM platform.scope_key AS k ORDER BY k.made_at DESC, k.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no key signs a scope: the migration run makes one'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  practice_list := coalesce(
    (SELECT string_agg(listed.practice::text, ',' ORDER BY listed.practice)
       FROM (SELECT DISTINCT unnest(practices) AS practice) AS listed), '');
  -- Each permission by its marks: any mark at all, that of the whole firm, that of the
  -- assigned practices. One that came with several marks stands in each list it belongs to.
  SELECT coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C"), ''),
         coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C") FILTER (WHERE listed.of_firm), ''),
         coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C") FILTER (WHERE listed.of_assigned), '')
    INTO permission_list, firm_list, assigned_list
    FROM (SELECT held.code, bool_or(held.mark = 'firm') AS of_firm, bool_or(held.mark = 'assigned') AS of_assigned
            FROM unnest(permissions, marks) AS held (code, mark) GROUP BY held.code) AS listed;
  -- Typed values in a fixed order, each of a stated length, so that no two scopes give the
  -- same bytes. With pg_current_xact_id() the transaction has its identifier.
  head := decode('73636f706502', 'hex')
    || uuid_send(firm) || uuid_send(coalesce(account, nobody))
    || set_byte(decode('00', 'hex'), 0, kind_code) || set_byte(decode('00', 'hex'), 0, origin_code)
    || set_byte(decode('00', 'hex'), 0, every_practice::integer)
    || int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id())
    || platform.scope_list(practice_list) || platform.scope_list(permission_list)
    || platform.scope_list(firm_list) || platform.scope_list(assigned_list)
    || set_byte(decode('00', 'hex'), 0, octet_length(purpose)) || convert_to(purpose, 'UTF8');
  PERFORM set_config('rcm.scope_practices', practice_list, true),
          set_config('rcm.scope_permissions', permission_list, true),
          set_config('rcm.scope_permissions_firm', firm_list, true),
          set_config('rcm.scope_permissions_assigned', assigned_list, true),
          set_config('rcm.scope_head',
                     encode(head || sha256(present.outer_pad || sha256(present.inner_pad || head)), 'hex'),
                     true);
END
$$;

-- The three openers are as they were, but that each hands the marks to the writer.
CREATE OR REPLACE FUNCTION platform.scope_begin(
  token text,
  OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text,
  OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[],
  OUT permissions text[], OUT marks text[], OUT abroad_firm boolean,
  OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone
) RETURNS SETOF record
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- The names of what is returned are names of columns too. A name without its owner is
-- the column's; the token and the clock are therefore always written with theirs, so
-- that a column of a later table cannot take their place.
#variable_conflict use_column
<<opener>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- The rows are read as they are now. A transaction of another level reads them as
  -- they were at its first statement: a user who was removed since would still open.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- IS NOT TRUE: a null token is no token.
  IF (scope_begin.token ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RETURN;
  END IF;

  -- One statement, so that every row is of one moment.
  SELECT s.id, a.id, f.id, f.state, f.restricted_administration,
         EXISTS (SELECT FROM identity.practice_assignment p
                  WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                    AND p.state = 'in_force' AND p.all_practices),
         coalesce((SELECT array_agg(p.practice_id ORDER BY p.practice_id)
                     FROM identity.practice_assignment p
                    WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                      AND p.state = 'in_force' AND NOT p.all_practices), '{}'),
         held.names, held.marks,
         EXISTS (SELECT FROM identity.location_setting l
                  WHERE l.firm_id = f.id AND l.level = 'firm' AND l.matter = 'viewing'
                    AND l.state = 'in_force' AND l.allowed),
         coalesce((SELECT array_agg(l.practice_id ORDER BY l.practice_id)
                     FROM identity.location_setting l
                    WHERE l.firm_id = f.id AND l.level = 'practice' AND l.matter = 'viewing'
                      AND l.state = 'in_force' AND l.allowed), '{}'),
         s.last_authenticated_at
    INTO session_id, account_id, firm_id, firm_state, restricted_administration,
         every_practice, practices, permissions, marks, abroad_firm, abroad_practices,
         last_authenticated_at
    FROM identity.session s
    JOIN identity.account a ON a.firm_id = s.firm_id AND a.id = s.account_id
    JOIN identity.firm f ON f.id = s.firm_id
   CROSS JOIN LATERAL (
     SELECT coalesce(array_agg(pair.name ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS names,
            coalesce(array_agg(pair.scope_mark ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS marks
       FROM (SELECT DISTINCT p.name, rp.scope_mark
               FROM identity.role_grant g
               JOIN identity.role r ON r.code = g.role_code AND r.state = 'in_force'
               JOIN identity.role_permission rp ON rp.role_id = r.id
               JOIN identity.permission p ON p.id = rp.permission_id AND p.state = 'in_force'
              -- A firm user holds roles of the firm's side only: the table refuses another.
              WHERE g.firm_id = a.firm_id AND g.account_id = a.id AND g.state = 'in_force') pair
   ) held
   WHERE s.identifier_hash = sha256(convert_to(scope_begin.token, 'UTF8'))
     AND s.state = 'active'
     AND opener.moment < s.last_activity_at + interval '15 minutes'
     AND opener.moment < s.started_at + interval '12 hours'
     -- A time that has not come yet would stretch both limits. The minute is for a clock
     -- that was set back.
     AND s.last_activity_at < opener.moment + interval '1 minute'
     -- One token is one session. The key of the table lets two firms hold one hash; a
     -- token that fits two rows, whatever their state, opens neither.
     AND (SELECT count(*) FROM identity.session twin
           WHERE twin.identifier_hash = s.identifier_hash) = 1
     AND a.kind = 'firm_user' AND a.state = 'active'
     AND f.state <> 'closed';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF every_practice THEN
    practices := '{}';
  END IF;

  -- The writer signs each permission once, and beside it which of its marks it came with.
  PERFORM platform.scope_write(firm_id, account_id, 'staff', 'person', every_practice,
    practices, permissions, marks, '');
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION platform.scope_begin_step(step uuid, token bytea) RETURNS TABLE (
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
    SELECT (SELECT CASE k.role WHEN 'job_interactive' THEN 'rcm_job_interactive'
                               WHEN 'job_normal' THEN 'rcm_job_normal'
                               WHEN 'job_bulk' THEN 'rcm_job_bulk' END
              FROM queue.step_kind AS k WHERE k.code = opener.envelope.step_kind) = session_user AS is_its_login,
           j.state IN ('queued', 'running') AS is_open,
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
      -- Before anything that says how the job stands. The same as for a step that is not the
      -- caller's: the caller lets go of it, and ends, counts and stops nothing.
      WHEN found_now.is_its_login IS NOT TRUE THEN 'gone'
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
      found_now.all_practices, found_now.practices, found_now.names, found_now.marks, found_now.purpose);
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

CREATE OR REPLACE FUNCTION platform.scope_begin_platform_step(step uuid, token bytea) RETURNS TABLE (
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
      PERFORM platform.scope_write(found_now.firm_id, NULL, 'platform', 'platform', true, '{}', '{}', '{}',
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

DROP FUNCTION platform.scope_write(uuid, uuid, text, text, boolean, uuid[], text[], text);
-- migrate:down
