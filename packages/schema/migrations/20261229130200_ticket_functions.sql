-- owner: rcm_owner_files
-- migrate:up
-- How one document is taken away: a ticket, then its one use (FR-P3-147, FR-P3-148, FR-P4-023).
-- The owner sees the rows of every firm: the conditions below are the wall, and which document
-- a caller may see is what `files.part_visible` says, at both steps.

-- What a download needs of a document, for a member of the staff who may see it and may take
-- documents away. Nothing says what kind of file the content of an archive is.
CREATE FUNCTION files.part_download(part uuid) RETURNS TABLE (
  practice_id uuid, object uuid, content_hash bytea, file_kind text, document_kind text, is_ready boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.practice_id, p.object, p.content_hash, CASE WHEN f.file_kind <> 'zip' THEN f.file_kind END,
         p.document_kind, p.state IN ('ready', 'needs_attention') AND p.object IS NOT NULL
    FROM files.part AS p
    LEFT JOIN files.received_file AS f ON f.firm_id = p.firm_id AND f.id = p.received_file_id
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND p.id = part_download.part
     AND platform.scope_reaches('file.download', p.practice_id)
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;

-- Writes a ticket for the caller, of which only the hash comes here.
CREATE FUNCTION files.ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval)
  RETURNS TABLE (ticket uuid, expires_at timestamp with time zone)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
  wanted record;
BEGIN
  SELECT d.practice_id, d.is_ready INTO wanted FROM files.part_download(ticket_issue.part) AS d;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF wanted.is_ready IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  RETURN QUERY
  INSERT INTO files.ticket AS t
         (firm_id, practice_id, ticket_hash, account_id, part_id, file_hash, purpose, issued_at, expires_at, state)
  VALUES (platform.scope_firm(), wanted.practice_id, ticket_issue.hash, platform.scope_account(), ticket_issue.part,
          ticket_issue.file_hash, 'single_document', moment, moment + ticket_issue.lasts, 'issued')
  RETURNING t.id, t.expires_at;
END
$$;

-- Uses a ticket up, once, for the account it was issued to, and gives what a download needs of
-- its document. "unknown" is also the ticket of another person or of another practice.
CREATE FUNCTION files.ticket_take(practice uuid, hash bytea) RETURNS TABLE (
  outcome text, ticket uuid, part uuid, file_hash bytea, content_hash bytea, object uuid, file_kind text, document_kind text
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  ready boolean;
BEGIN
  UPDATE files.ticket AS t SET state = 'used', used_at = clock_timestamp()
   WHERE t.firm_id = platform.scope_firm() AND t.ticket_hash = ticket_take.hash
     AND t.account_id = platform.scope_account() AND t.practice_id IS NOT DISTINCT FROM ticket_take.practice
     AND t.state = 'issued' AND t.expires_at > clock_timestamp()
  RETURNING t.id, t.part_id, t.file_hash INTO ticket, part, file_hash;
  IF NOT FOUND THEN
    SELECT CASE t.state WHEN 'used' THEN 'used' ELSE 'expired' END, t.id, t.part_id, t.file_hash
      INTO outcome, ticket, part, file_hash
      FROM files.ticket AS t
     WHERE t.firm_id = platform.scope_firm() AND t.ticket_hash = ticket_take.hash
       AND t.account_id = platform.scope_account() AND t.practice_id IS NOT DISTINCT FROM ticket_take.practice;
    outcome := coalesce(outcome, 'unknown');
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT d.is_ready, d.content_hash, d.object, d.file_kind, d.document_kind
    INTO ready, content_hash, object, file_kind, document_kind
    FROM files.part_download(part) AS d;
  outcome := CASE WHEN ready THEN 'taken' ELSE 'hidden' END;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  files.part_download(uuid),
  files.ticket_issue(uuid, bytea, bytea, interval),
  files.ticket_take(uuid, bytea)
  TO rcm_application;
-- migrate:down
