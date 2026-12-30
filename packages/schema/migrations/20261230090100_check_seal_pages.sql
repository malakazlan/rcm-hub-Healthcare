-- owner: rcm_owner_files
-- migrate:up
-- Seals a checked file as before, and with each part its pages, as they were surveyed. How
-- many pages a part has is how many it is given: what the file says of itself is no fact.
CREATE OR REPLACE FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb)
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
  -- One without pages says so, and has no version of a drawing.
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (pages jsonb, drawing_version text)
              WHERE jsonb_typeof(p.pages) IS DISTINCT FROM 'array'
                 OR (p.pages = '[]') IS DISTINCT FROM (p.drawing_version IS NULL)) THEN
    RAISE EXCEPTION 'a part does not tell its pages and how they are drawn' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (pages jsonb),
                         jsonb_array_elements(p.pages) WITH ORDINALITY AS g (page, place)
              WHERE g.page -> 'number' IS DISTINCT FROM to_jsonb(g.place)) THEN
    RAISE EXCEPTION 'the pages of a part do not run from 1' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin,
                          origin_account_id, received_at, received_file_hash, content_hash, byte_ranges,
                          page_count, file_name, retention_start, reason, object, state)
  SELECT p.id, held.firm_id, practice, held.receipt_id, held.id, p.number, held.origin,
         held.origin_account_id, held.received_at, p.received_file_hash, p.content_hash, p.byte_ranges,
         nullif(jsonb_array_length(p.pages), 0), p.file_name,
         -- The day of the receipt in UTC: a day by the zone of the session would be anybody's.
         (held.received_at AT TIME ZONE 'UTC')::date, 'reader_down', p.object, 'waiting'
    FROM jsonb_to_recordset(parts) AS p (
           id uuid, number integer, object uuid, content_hash bytea, received_file_hash bytea,
           byte_ranges jsonb, pages jsonb, file_name text);
  GET DIAGNOSTICS made = ROW_COUNT;
  INSERT INTO files.page (firm_id, practice_id, part_id, received_file_id, file_page_number, part_page_number,
                          width, height, drawing_version, restricted_kind, is_protected)
  SELECT p.firm_id, p.practice_id, p.id, p.received_file_id, g.number, g.number,
         g.width, g.height, told.drawing_version, p.restricted_kind, p.is_protected
    FROM jsonb_to_recordset(parts) AS told (id uuid, pages jsonb, drawing_version text)
    JOIN files.part AS p ON p.firm_id = held.firm_id AND p.id = told.id
   CROSS JOIN jsonb_to_recordset(told.pages) AS g (number integer, width integer, height integer);
  UPDATE files.received_file AS f
     SET state = 'sealed', file_kind = kind, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  outcome := 'sealed';
  RETURN NEXT;
END
$$;

-- What a download needs of a document, as before. It is not ready while one of its pages is
-- masked or is to be, or shows a cheque or a card: its bytes would show what the mask covers.
CREATE OR REPLACE FUNCTION files.part_download(part uuid) RETURNS TABLE (
  practice_id uuid, object uuid, content_hash bytea, file_kind text, document_kind text, is_ready boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.practice_id, p.object, p.content_hash, CASE WHEN f.file_kind <> 'zip' THEN f.file_kind END,
         p.document_kind,
         p.state IN ('ready', 'needs_attention') AND p.object IS NOT NULL
         AND NOT EXISTS (
           SELECT FROM files.page AS g
            WHERE g.firm_id = p.firm_id AND g.part_id = p.id
              AND (g.mask_state <> 'none' OR g.page_kind IN ('cheque', 'card')
                   OR EXISTS (SELECT FROM files.page_mask AS m
                               WHERE m.firm_id = g.firm_id AND m.page_id = g.id
                                 AND m.state IN ('proposed', 'in_force'))))
    FROM files.part AS p
    LEFT JOIN files.received_file AS f ON f.firm_id = p.firm_id AND f.id = p.received_file_id
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND p.id = part_download.part
     AND platform.scope_reaches('file.download', p.practice_id)
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;
-- migrate:down
