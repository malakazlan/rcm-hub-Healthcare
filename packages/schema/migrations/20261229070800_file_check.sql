-- owner: rcm_owner_files
-- migrate:up
-- The check of a received file moves it from one state to the next in five functions, which a
-- step of a job calls (SR-P4-029, ST-P4-024). The firm is of the scope and never of the
-- caller, and the owner sees the rows of every firm: the conditions below are the wall.

-- The file of the scope's firm, held until the transaction ends: its live key first and then
-- the file, in the one lock order (record 055). `checking`: it has to be under a check.
CREATE FUNCTION files.check_held(received_file uuid, checking boolean) RETURNS files.received_file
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
  IF checking AND held.state <> 'checking' THEN
    RAISE EXCEPTION 'the file is not being checked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN held;
END
$$;

-- The practice for which a file was uploaded.
CREATE FUNCTION files.check_practice(held files.received_file) RETURNS uuid
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  practice uuid;
BEGIN
  SELECT u.practice_id INTO practice FROM files.upload AS u
    WHERE u.firm_id = held.firm_id AND u.received_file_id = held.id;
  IF practice IS NULL THEN
    RAISE EXCEPTION 'the practice of the file is not known' USING ERRCODE = 'check_violation';
  END IF;
  RETURN practice;
END
$$;

-- Begins a check: "begun" with what the work outside needs, "not_now" when the file is not one
-- to check, or "needs_person" when its check has failed three times.
CREATE FUNCTION files.check_begin(received_file uuid) RETURNS TABLE (
  outcome text, object uuid, size bigint, practice uuid, account uuid, file_name text
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, false);
BEGIN
  IF held.state NOT IN ('received', 'waiting', 'failed') THEN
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

-- Puts the file back to wait for what its check needs.
CREATE FUNCTION files.check_wait(received_file uuid, reason text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  IF (check_wait.reason IN ('scanner_down', 'signatures_old')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a file does not wait for this reason' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE files.received_file AS f
     SET state = 'waiting', reason = check_wait.reason, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  RETURN 'waiting';
END
$$;

-- Notes that the check itself failed, and how often it has by now.
CREATE FUNCTION files.check_fail(received_file uuid, reason text) RETURNS TABLE (outcome text, attempts integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  IF check_fail.reason IS DISTINCT FROM 'worker_failed' THEN
    RAISE EXCEPTION 'a check does not fail for this reason' USING ERRCODE = 'check_violation';
  END IF;
  outcome := 'failed';
  attempts := held.failed_attempts + 1;
  UPDATE files.received_file AS f
     SET state = 'failed', failed_attempts = attempts, reason = check_fail.reason, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  RETURN NEXT;
END
$$;

-- Refuses the file for what it is: its record is all that is left, with the keyed hash that its
-- live key held, and the same bytes can be received again. A reason that is not of the file
-- itself, as a scanner that is down, never comes to this.
-- It answers the object, whose bytes and key the caller discards after the commit.
CREATE FUNCTION files.check_refuse(received_file uuid, reason text)
  RETURNS TABLE (outcome text, object uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  keyed_hash bytea;
BEGIN
  IF (check_refuse.reason IN ('not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan',
                              'scan_partial')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a file is not refused for this reason' USING ERRCODE = 'check_violation';
  END IF;
  -- A later receipt of the same bytes names this one as the earlier, which is gone now.
  UPDATE files.received_file AS f
     SET earlier_receipt_id = NULL, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.earlier_receipt_id = held.receipt_id;
  DELETE FROM files.received_file AS f WHERE f.firm_id = held.firm_id AND f.id = held.id;
  DELETE FROM files.received_file_live_key AS k WHERE k.firm_id = held.firm_id AND k.id = held.receipt_id
    RETURNING k.content_hash INTO keyed_hash;
  INSERT INTO files.refused_file_record (firm_id, content_hash, size, reason, account_id)
  VALUES (held.firm_id, keyed_hash, held.size, check_refuse.reason, held.origin_account_id);
  outcome := 'refused';
  object := held.object;
  RETURN NEXT;
END
$$;

-- Seals the file with its kind and makes its parts, each with the row of its object there
-- already. Each element of `parts` holds id, number, object, content_hash, received_file_hash,
-- byte_ranges, page_count and file_name, a hash as the text of a bytea. It answers how many
-- parts were made.
CREATE FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb)
  RETURNS TABLE (outcome text, made integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  practice constant uuid := files.check_practice(held);
BEGIN
  IF kind IS NULL OR jsonb_typeof(parts) IS DISTINCT FROM 'array' OR parts = '[]' THEN
    RAISE EXCEPTION 'a file is sealed with its kind and one part at the least'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The object of a part is of that part alone. With the bytes of the file, or of another part,
  -- it would lose them when that one is erased.
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (id uuid, object uuid)
              WHERE NOT EXISTS (SELECT FROM files.stored_object AS s
                                 WHERE s.firm_id = held.firm_id AND s.id = p.object AND s.practice_id = practice
                                   AND s.owner_type = 'part' AND s.owner_id = p.id)) THEN
    RAISE EXCEPTION 'a part has no object of its own' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin,
                          origin_account_id, received_at, received_file_hash, content_hash, byte_ranges,
                          page_count, file_name, retention_start, reason, object, state)
  SELECT p.id, held.firm_id, practice, held.receipt_id, held.id, p.number, held.origin,
         held.origin_account_id, held.received_at, p.received_file_hash, p.content_hash, p.byte_ranges,
         -- The day of the receipt in UTC: a day by the zone of the session would be anybody's.
         p.page_count, p.file_name, (held.received_at AT TIME ZONE 'UTC')::date, 'reader_down', p.object, 'waiting'
    FROM jsonb_to_recordset(parts) AS p (
           id uuid, number integer, object uuid, content_hash bytea, received_file_hash bytea,
           byte_ranges jsonb, page_count integer, file_name text);
  GET DIAGNOSTICS made = ROW_COUNT;
  UPDATE files.received_file AS f
     SET state = 'sealed', file_kind = kind, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  outcome := 'sealed';
  RETURN NEXT;
END
$$;

-- The login that the kind of the step is registered to, and no other.
GRANT EXECUTE ON FUNCTION
  files.check_begin(uuid),
  files.check_wait(uuid, text),
  files.check_fail(uuid, text),
  files.check_refuse(uuid, text),
  files.check_seal(uuid, text, jsonb)
  TO rcm_job_normal;
-- migrate:down
