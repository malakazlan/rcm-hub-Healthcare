-- owner: rcm_owner_files
-- migrate:up
-- The one way by which an uploaded file becomes a received one (SR-P4-029). Its caller, who
-- holds the lock on the upload, says which upload, which stored object and what the bytes
-- are; the firm and the person are of the scope. It answers "received" with the receipt, or
-- "duplicate" with what the firm knows of the receipt it has, and then it wrote nothing. The
-- owner sees the rows of every firm: the conditions below are the wall.
CREATE FUNCTION files.receive_file(
  upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text
) RETURNS TABLE (
  outcome text, receipt uuid, earlier_received_at timestamp with time zone, earlier_account uuid, earlier_practice uuid
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- A name without its owner is the column's: every argument is written with the function's.
#variable_conflict use_column
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
BEGIN
  -- The owner passes by the policies that ask this of a login, so it is asked here.
  IF platform.scope_is_of_staff() IS NOT TRUE OR firm IS NULL OR person IS NULL THEN
    RAISE EXCEPTION 'a file is received under the scope of a person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Another person's upload, another firm's and one that is not there have one answer.
  IF NOT EXISTS (
       SELECT FROM files.upload AS u
        WHERE u.firm_id = firm AND u.account_id = person AND u.id = receive_file.upload
          AND u.state = 'open' AND u.bytes_stored = u.declared_size
          AND u.declared_size = receive_file.size) THEN
    RAISE EXCEPTION 'the upload is not one that can be completed'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- Another transaction that receives the same bytes is waited for: one of the two is first.
  INSERT INTO files.received_file_live_key AS k (firm_id, content_hash)
  VALUES (firm, receive_file.keyed_hash)
  ON CONFLICT (firm_id, content_hash) WHERE is_live DO NOTHING
  RETURNING k.id INTO receipt;
  IF NOT FOUND THEN
    outcome := 'duplicate';
    SELECT f.received_at, f.origin_account_id, u.practice_id
      INTO earlier_received_at, earlier_account, earlier_practice
      FROM files.received_file_live_key AS k
      JOIN files.received_file AS f ON f.firm_id = k.firm_id AND f.receipt_id = k.id
      LEFT JOIN files.upload AS u ON u.firm_id = f.firm_id AND u.received_file_id = f.id
     WHERE k.firm_id = firm AND k.content_hash = receive_file.keyed_hash AND k.is_live;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO files.received_file (id, firm_id, receipt_id, content_hash, size, file_name, origin,
                                   origin_account_id, earlier_receipt_id, object, state)
  VALUES (receive_file.received_file, firm, receipt, receive_file.content_hash, receive_file.size,
          receive_file.file_name, 'upload', person,
          (SELECT k.id FROM files.received_file_live_key AS k
            WHERE k.firm_id = firm AND k.content_hash = receive_file.keyed_hash AND NOT k.is_live
            ORDER BY k.id DESC LIMIT 1),
          receive_file.object, 'received');
  outcome := 'received';
  RETURN NEXT;
END
$$;

-- How many bytes the open uploads of the firm still bring. A person sees their own uploads
-- alone, and the disk has to hold those of everybody.
CREATE FUNCTION files.upload_bytes_awaited() RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN (SELECT coalesce(sum(u.declared_size - u.bytes_stored), 0)::bigint
            FROM files.upload AS u
           WHERE u.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND u.state = 'open'
             AND u.expires_at > clock_timestamp());

GRANT EXECUTE ON FUNCTION
  files.receive_file(uuid, uuid, uuid, bytea, bytea, bigint, text), files.upload_bytes_awaited()
  TO rcm_application;
-- migrate:down
