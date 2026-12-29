-- owner: rcm_owner_files
-- migrate:up
-- How a document is taken out of use and brought back, and how a failed file is given up
-- (FR-P4-025, FR-P4-124, FR-P4-157, SR-P4-029). The owner sees the rows of every firm: the
-- conditions below are the wall. A document that its caller may not see has one answer with
-- one that is not there.

-- The firm of the scope, for a member of the staff.
CREATE FUNCTION files.removal_firm() RETURNS uuid
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'files are removed by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN platform.scope_firm();
END
$$;

-- Refuses one whose right to remove files does not reach the practice, or the firm where there
-- is none. It is asked of what its caller may see: of the rest nothing is said before.
CREATE FUNCTION files.removal_allowed(practice uuid) RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF platform.scope_reaches('file.remove', practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'files are removed by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- The received file of a receipt of the scope's firm, held until the transaction ends: its
-- live key first and then the file, in the one lock order (record 055). A document is held
-- after both. The file is null when it has been erased.
CREATE FUNCTION files.receipt_held(receipt uuid) RETURNS files.received_file
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.received_file;
BEGIN
  PERFORM FROM files.received_file_live_key AS k
    WHERE k.firm_id = platform.scope_firm() AND k.id = receipt_held.receipt
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.received_file AS f
    WHERE f.firm_id = platform.scope_firm() AND f.receipt_id = receipt_held.receipt
      FOR NO KEY UPDATE;
  RETURN held;
END
$$;

-- Ends the live key of a receipt, of which nothing is in use any more: the same bytes can be
-- received again (FR-P4-040). One that has ended stays so.
CREATE FUNCTION files.end_live_key(receipt uuid) RETURNS void
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE files.received_file_live_key AS k SET is_live = false
   WHERE k.firm_id = platform.scope_firm() AND k.id = end_live_key.receipt AND k.is_live
$$;

-- Takes a document that its caller sees out of use. The version is the one that the caller
-- decided on. It says whether nothing of the received file is in use now.
CREATE FUNCTION files.part_remove(part uuid, version integer, reason text)
  RETURNS TABLE (removal_id uuid, state_before text, file_now_unlive boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := files.removal_firm();
  held files.part;
BEGIN
  -- Read without a lock for its receipt, whose key comes first, and read again when it is held.
  SELECT p.* INTO held FROM files.part AS p WHERE p.firm_id = firm AND p.id = part_remove.part;
  IF files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(held.practice_id);
  PERFORM files.receipt_held(held.receipt_id);
  held := files.kind_held(part);
  -- What another act did to it in between.
  IF (held.version = part_remove.version AND held.file_state_ok
      AND held.state IN ('ready', 'needs_attention', 'failed')
      AND files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                             held.practice_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  UPDATE files.part AS p SET state = 'removed', version = p.version + 1
   WHERE p.firm_id = firm AND p.id = held.id;
  state_before := held.state;
  INSERT INTO files.removal AS r (firm_id, practice_id, part_id, reason_code, state_before, removed_by, state)
  VALUES (firm, held.practice_id, held.id, part_remove.reason, held.state, platform.scope_account(), 'hidden')
  RETURNING r.id INTO removal_id;
  file_now_unlive := NOT EXISTS (
    SELECT FROM files.part AS p
     WHERE p.firm_id = firm AND p.receipt_id = held.receipt_id
       AND p.state NOT IN ('removed', 'replaced_by_split', 'being_erased'));
  IF file_now_unlive THEN
    PERFORM files.end_live_key(held.receipt_id);
  END IF;
  RETURN NEXT;
END
$$;

-- Brings a removed document back to the state it had, within 30 days, for one who saw it then.
-- It is refused while the same bytes are live under another receipt (FR-P4-124).
CREATE FUNCTION files.part_restore(removal uuid)
  RETURNS TABLE (part_id uuid, practice_id uuid, state_now text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := files.removal_firm();
  gone files.removal;
  held files.part;
BEGIN
  -- Read without a lock for the receipt, and read again when all three rows are held.
  SELECT r.* INTO gone FROM files.removal AS r WHERE r.firm_id = firm AND r.id = part_restore.removal;
  SELECT p.* INTO held FROM files.part AS p WHERE p.firm_id = firm AND p.id = gone.part_id;
  -- The gate as it was before the removal: of the kind and the practice, and not of the state.
  IF files.part_visible(gone.state_before, true, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(held.practice_id);
  PERFORM files.receipt_held(held.receipt_id);
  held := files.kind_held(held.id);
  SELECT r.* INTO gone FROM files.removal AS r WHERE r.firm_id = firm AND r.id = gone.id;
  IF held.file_state_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'quarantined' USING ERRCODE = 'check_violation', CONSTRAINT = 'quarantined';
  END IF;
  IF (gone.state = 'hidden' AND held.state = 'removed') IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  -- A length between two times: a time plus 30 days would depend on the zone of the session.
  IF (clock_timestamp() - gone.removed_at < interval '30 days') IS NOT TRUE THEN
    RAISE EXCEPTION 'too_late' USING ERRCODE = 'check_violation', CONSTRAINT = 'too_late';
  END IF;
  BEGIN
    UPDATE files.received_file_live_key AS k SET is_live = true
     WHERE k.firm_id = firm AND k.id = held.receipt_id AND NOT k.is_live;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'other_receipt_live' USING ERRCODE = 'check_violation', CONSTRAINT = 'other_receipt_live';
  END;
  UPDATE files.part AS p SET state = gone.state_before, version = p.version + 1
   WHERE p.firm_id = firm AND p.id = held.id;
  UPDATE files.removal AS r
     SET state = 'restored', restored_by = platform.scope_account(), restored_at = clock_timestamp(),
         version = r.version + 1
   WHERE r.firm_id = firm AND r.id = gone.id;
  part_id := held.id;
  practice_id := held.practice_id;
  state_now := gone.state_before;
  RETURN NEXT;
END
$$;

-- Gives up a received file whose check failed, once: it stays failed, and the same bytes can be
-- received again. It has no document, and is of the practice that its upload came for. One of
-- another practice than the caller names, or holds, has one answer with one that is not there.
CREATE FUNCTION files.file_give_up(practice uuid, received_file uuid, reason text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := files.removal_firm();
  held files.received_file;
  made uuid;
BEGIN
  -- The receipt of a file never changes, so it is the one that is read before the lock.
  held := files.receipt_held((SELECT f.receipt_id FROM files.received_file AS f
                               WHERE f.firm_id = firm AND f.id = file_give_up.received_file));
  -- The practice is asked as of a document that failed: the gate without its kind.
  IF held.id IS NULL OR files.check_practice(held) IS DISTINCT FROM practice
     OR files.part_in_scope('failed', true, NULL, practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(practice);
  IF held.state <> 'failed' OR held.given_up_at IS NOT NULL THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  INSERT INTO files.removal AS r (firm_id, practice_id, received_file_id, reason_code, state_before, removed_by, state)
  VALUES (firm, practice, held.id, file_give_up.reason, 'failed', platform.scope_account(), 'hidden')
  RETURNING r.id INTO made;
  UPDATE files.received_file AS f SET given_up_at = clock_timestamp(), version = f.version + 1
   WHERE f.firm_id = firm AND f.id = held.id;
  PERFORM files.end_live_key(held.receipt_id);
  RETURN made;
END
$$;

-- The removed documents of a practice that its caller could see before, the last removed
-- first. Without a practice they are those of the firm.
CREATE FUNCTION files.removals_of(practice uuid, "limit" integer) RETURNS TABLE (
  id uuid, part_id uuid, practice_id uuid, document_kind text, page_count integer,
  received_at timestamp with time zone, file_name text, reason_code text,
  removed_at timestamp with time zone, removed_by uuid
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := files.removal_firm();
BEGIN
  PERFORM files.removal_allowed(removals_of.practice);
  IF (removals_of."limit" BETWEEN 1 AND 100) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 100 removals' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT r.id, r.part_id, p.practice_id, p.document_kind, p.page_count, p.received_at, p.file_name,
         r.reason_code, r.removed_at, r.removed_by
    FROM files.removal AS r
    JOIN files.part AS p ON p.firm_id = r.firm_id AND p.id = r.part_id AND p.state = 'removed'
   WHERE r.firm_id = firm AND r.state = 'hidden'
     AND p.practice_id IS NOT DISTINCT FROM removals_of.practice
     AND files.part_visible(r.state_before, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
   ORDER BY r.id DESC
   LIMIT removals_of."limit";
END
$$;

-- Begins a check as before, and never again of a file that was given up: its bytes can be
-- live under another receipt by then.
CREATE OR REPLACE FUNCTION files.check_begin(received_file uuid) RETURNS TABLE (
  outcome text, object uuid, size bigint, practice uuid, account uuid, file_name text
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, false);
BEGIN
  IF held.state NOT IN ('received', 'waiting', 'failed') OR held.given_up_at IS NOT NULL THEN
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

GRANT EXECUTE ON FUNCTION
  files.part_remove(uuid, integer, text),
  files.part_restore(uuid),
  files.file_give_up(uuid, uuid, text),
  files.removals_of(uuid, integer)
  TO rcm_application;
-- migrate:down
