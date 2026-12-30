-- owner: rcm_owner_files
-- migrate:up
-- What the step that checks a file needs of the store. `files.check_held` is the wall of each:
-- the scope of a step, a file of its firm and of a practice of the scope, and here one that is
-- under a check.

-- As before, and the practice of the file is one of the scope: a job may have fewer than its
-- firm has.
CREATE OR REPLACE FUNCTION files.check_held(received_file uuid, checking boolean) RETURNS files.received_file
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  held files.received_file;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a file is checked under the scope of a step'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The key of a file never changes, so it is the one that is read before the lock.
  PERFORM FROM files.received_file_live_key AS k
    WHERE k.firm_id = firm
      AND k.id = (SELECT f.receipt_id FROM files.received_file AS f
                   WHERE f.firm_id = firm AND f.id = check_held.received_file)
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.received_file AS f
    WHERE f.firm_id = firm AND f.id = check_held.received_file
      FOR NO KEY UPDATE;
  -- One of another firm and one that is not there have one answer.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the file is not one of the firm' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (platform.scope_all() OR files.check_practice(held) = ANY (platform.scope_practices())) IS NOT TRUE THEN
    RAISE EXCEPTION 'the file is not one of the practices of the scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF checking AND held.state <> 'checking' THEN
    RAISE EXCEPTION 'the file is not being checked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN held;
END
$$;

-- Begins a check as before, and one that is under a check too: a file has one step, and one
-- lease of it at a time, so whoever began it last is gone. What that one still writes finds
-- its lease ended. A file that was given up stays left alone.
CREATE OR REPLACE FUNCTION files.check_begin(received_file uuid) RETURNS TABLE (
  outcome text, object uuid, size bigint, practice uuid, account uuid, file_name text
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, false);
BEGIN
  IF held.state NOT IN ('received', 'waiting', 'failed', 'checking') OR held.given_up_at IS NOT NULL THEN
    outcome := 'not_now';
  ELSIF held.state = 'failed' AND held.failed_attempts >= 3 THEN
    outcome := 'needs_person';
  ELSE
    outcome := 'begun';
    object := held.object;
    size := held.size;
    practice := files.check_practice(held);
    account := held.origin_account_id;
    file_name := held.file_name;
    UPDATE files.received_file AS f
       SET state = 'checking', reason = NULL, version = f.version + 1
     WHERE f.firm_id = held.firm_id AND f.id = held.id;
  END IF;
  RETURN NEXT;
END
$$;

-- What opens the object of the file, and the keyed hash that its live key holds.
CREATE FUNCTION files.check_object(received_file uuid) RETURNS TABLE (
  object_token uuid, key_reference uuid, content_hash bytea, state text, keyed_hash bytea
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  RETURN QUERY
  SELECT s.object_token, s.key_reference, s.content_hash, s.state, k.content_hash
    FROM files.stored_object AS s
    JOIN files.received_file_live_key AS k ON k.firm_id = s.firm_id AND k.id = held.receipt_id
   WHERE s.firm_id = held.firm_id AND s.id = held.object;
END
$$;

-- Writes the row of a sealed object that a part of the file will own, and answers its id.
CREATE FUNCTION files.object_record(
  received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  made constant uuid := uuidv7();
BEGIN
  INSERT INTO files.stored_object
         (id, firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
  VALUES (made, held.firm_id, files.check_practice(held), 'part', object_record.part, object_record.object_token,
          object_record.size, object_record.content_hash, object_record.key_reference);
  RETURN made;
END
$$;

GRANT EXECUTE ON FUNCTION
  files.check_object(uuid),
  files.object_record(uuid, uuid, uuid, bigint, bytea, uuid)
  TO rcm_job_normal;
-- migrate:down
