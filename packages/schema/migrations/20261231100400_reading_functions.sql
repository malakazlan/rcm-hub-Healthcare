-- owner: rcm_owner_files
-- migrate:up
-- Seals a checked file as before, and with each part the kind of its bytes: that of an entry of
-- an archive is told by nothing else.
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
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (kind text) WHERE p.kind IS NULL) THEN
    RAISE EXCEPTION 'a part does not tell its kind' USING ERRCODE = 'check_violation';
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
                          page_count, file_kind, file_name, retention_start, reason, object, state)
  SELECT p.id, held.firm_id, practice, held.receipt_id, held.id, p.number, held.origin,
         held.origin_account_id, held.received_at, p.received_file_hash, p.content_hash, p.byte_ranges,
         nullif(jsonb_array_length(p.pages), 0), p.kind, p.file_name,
         -- The day of the receipt in UTC: a day by the zone of the session would be anybody's.
         (held.received_at AT TIME ZONE 'UTC')::date, 'reader_down', p.object, 'waiting'
    FROM jsonb_to_recordset(parts) AS p (
           id uuid, number integer, object uuid, content_hash bytea, received_file_hash bytea,
           byte_ranges jsonb, pages jsonb, kind text, file_name text);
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

-- What each function of a step that reads a document stands behind: the scope of a step, a part
-- of its firm and of a practice of the scope, held until the end of the transaction, after its
-- file. A function that changes pages holds them next. `reading` asks for one that is read.
CREATE FUNCTION files.read_held(part uuid, reading boolean) RETURNS files.part
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  held files.part;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a document is read under the scope of a step'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM FROM files.received_file AS f
    WHERE f.firm_id = firm
      AND f.id = (SELECT p.received_file_id FROM files.part AS p
                   WHERE p.firm_id = firm AND p.id = read_held.part)
      FOR NO KEY UPDATE;
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = firm AND p.id = read_held.part
      FOR NO KEY UPDATE;
  -- One of another firm and one that is not there have one answer.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the part is not one of the firm' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (platform.scope_all() OR held.practice_id = ANY (platform.scope_practices())) IS NOT TRUE THEN
    RAISE EXCEPTION 'the part is not one of the practices of the scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.practice_id IS NULL THEN
    RAISE EXCEPTION 'the practice of the part is not known' USING ERRCODE = 'check_violation';
  END IF;
  IF reading AND held.state <> 'reading' THEN
    RAISE EXCEPTION 'part_not_reading' USING ERRCODE = 'check_violation', CONSTRAINT = 'part_not_reading';
  END IF;
  RETURN held;
END
$$;

-- Where a rectangle of a picture of this size lies once the picture is turned, clockwise.
CREATE FUNCTION files.area_turned(area jsonb, turn integer, width integer, height integer) RETURNS jsonb
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE turn
           WHEN 0 THEN area
           WHEN 90 THEN jsonb_build_object('left', height - a.top - a.high, 'top', a.start,
                                           'width', a.high, 'height', a.wide)
           WHEN 180 THEN jsonb_build_object('left', width - a.start - a.wide, 'top', height - a.top - a.high,
                                            'width', a.wide, 'height', a.high)
           WHEN 270 THEN jsonb_build_object('left', a.top, 'top', width - a.start - a.wide,
                                            'width', a.high, 'height', a.wide)
         END
    FROM (SELECT (area ->> 'left')::integer, (area ->> 'top')::integer,
                 (area ->> 'width')::integer, (area ->> 'height')::integer) AS a (start, top, wide, high)
$$;

-- Begins the reading of a document, or begins again one whose step was lost on the way. The
-- pages are told in their order in the file, each with what is masked of it and whether a version
-- of the text has it already. A document that is its whole file is of the kind of the file, where
-- it was sealed before a part had one of its own. Of an entry of an archive nothing tells it.
CREATE FUNCTION files.read_begin(part uuid)
  RETURNS TABLE (outcome text, reason text, file_kind text, practice uuid, pages jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.part := files.read_held(part, false);
  kind constant text := coalesce(held.file_kind, (SELECT f.file_kind FROM files.received_file AS f
                                                   WHERE f.firm_id = held.firm_id AND f.id = held.received_file_id
                                                     AND f.file_kind <> 'zip'));
BEGIN
  IF held.state NOT IN ('waiting', 'reading', 'failed') OR held.reason IS NOT DISTINCT FROM 'over_plan_limit'
     OR held.page_count IS NULL OR NOT held.file_state_ok THEN
    outcome := 'not_now';
  ELSIF held.state = 'failed' AND held.failed_attempts >= 3 THEN
    outcome := 'needs_person';
  ELSIF kind IS NULL THEN
    outcome := 'not_now';
    reason := 'kind_unknown';
  ELSE
    PERFORM FROM files.page AS g
      WHERE g.firm_id = held.firm_id AND g.part_id = held.id
      ORDER BY g.id
        FOR NO KEY UPDATE;
    outcome := 'begun';
    file_kind := kind;
    practice := held.practice_id;
    SELECT jsonb_agg(jsonb_build_object(
             'id', g.id, 'number', g.file_page_number, 'width', g.width, 'height', g.height,
             'turn', g.turn_corrected, 'tilt', g.tilt_corrected, 'mask_state', g.mask_state,
             'version', g.version,
             'has_text', EXISTS (SELECT FROM files.text_version_page AS x
                                  WHERE x.firm_id = g.firm_id AND x.page_id = g.id),
             'masks', (SELECT coalesce(jsonb_agg(coalesce(m.area, to_jsonb('whole'::text)) ORDER BY m.id), '[]')
                         FROM files.page_mask AS m
                        WHERE m.firm_id = g.firm_id AND m.page_id = g.id AND m.state = 'in_force'))
             ORDER BY g.file_page_number)
      INTO pages
      FROM files.page AS g
     WHERE g.firm_id = held.firm_id AND g.part_id = held.id;
    UPDATE files.part AS p
       SET state = 'reading', reason = NULL, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
  END IF;
  RETURN NEXT;
END
$$;

-- Where the sealed bytes of a document are that is being read, and with which key they open.
CREATE FUNCTION files.read_object(part uuid)
  RETURNS TABLE (object_token uuid, key_reference uuid, content_hash bytea, state text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  held constant files.part := files.read_held(part, true);
BEGIN
  RETURN QUERY
  SELECT s.object_token, s.key_reference, s.content_hash, s.state
    FROM files.stored_object AS s
   WHERE s.firm_id = held.firm_id AND s.id = held.object;
END
$$;

-- The row of the object that holds the words of one page of a document that is being read.
CREATE FUNCTION files.text_object_record(
  part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
  made constant uuid := uuidv7();
BEGIN
  IF NOT EXISTS (SELECT FROM files.page AS g
                  WHERE g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = text_object_record.page) THEN
    RAISE EXCEPTION 'the page is not one of the part' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO files.stored_object
         (id, firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
  VALUES (made, held.firm_id, held.practice_id, 'text_page', text_object_record.page, text_object_record.object_token,
          text_object_record.size, text_object_record.content_hash, text_object_record.key_reference);
  RETURN made;
END
$$;

-- A reading that did not come to its end. The third time a person has to look.
CREATE FUNCTION files.read_fail(part uuid, reason text) RETURNS TABLE (outcome text, attempts integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
BEGIN
  IF read_fail.reason IS DISTINCT FROM 'worker_failed' THEN
    RAISE EXCEPTION 'a reading does not fail for this reason' USING ERRCODE = 'check_violation';
  END IF;
  outcome := 'failed';
  attempts := held.failed_attempts + 1;
  UPDATE files.part AS p
     SET state = 'failed', failed_attempts = attempts, reason = read_fail.reason, version = p.version + 1
   WHERE p.firm_id = held.firm_id AND p.id = held.id;
  RETURN NEXT;
END
$$;

-- Keeps what a reading found of every page, all of it or nothing: the words of the pages that
-- were read as one new version of the text, or what may be a cheque or a card as a mask that
-- waits for a person. With a card the document and its file are held, and have no version.
CREATE FUNCTION files.read_store(part uuid, reading jsonb) RETURNS TABLE (outcome text, text_version uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
  pages constant jsonb := reading -> 'pages';
  -- Of the version before this one, if there is any.
  earlier files.text_version;
BEGIN
  IF jsonb_typeof(pages) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'a reading tells of its pages' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = held.firm_id AND g.part_id = held.id
    ORDER BY g.id
      FOR NO KEY UPDATE;
  -- Whoever changed a page meanwhile may have masked what was read of it, or have decided on the
  -- mask for which it was left out: `waiting` names the pages that were.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, version integer)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = t.id
              WHERE g.version IS DISTINCT FROM t.version)
     OR EXISTS (SELECT FROM jsonb_array_elements_text(reading -> 'waiting') AS w (id)
                  JOIN files.page AS g ON g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = w.id::uuid
                 WHERE g.mask_state <> 'proposed') THEN
    RAISE EXCEPTION 'page_changed' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_changed';
  END IF;
  -- Each page of the document is told once, and none of another one. A page that waits for a
  -- person with a mask is not read, and nothing is told of it.
  IF (SELECT count(*) <> count(DISTINCT t.id) FROM jsonb_to_recordset(pages) AS t (id uuid))
     OR EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid)
                       FULL JOIN (SELECT g.id, g.mask_state FROM files.page AS g
                                   WHERE g.firm_id = held.firm_id AND g.part_id = held.id) AS g ON g.id = t.id
                 WHERE g.id IS NULL OR (t.id IS NULL) IS DISTINCT FROM (g.mask_state = 'proposed')) THEN
    RAISE EXCEPTION 'a reading does not tell of every page once' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (turn integer, outcome text, text_page jsonb, proposals jsonb)
              WHERE (t.turn IN (0, 90, 180, 270)
                     AND CASE WHEN jsonb_typeof(t.proposals) = 'array' THEN
                           CASE t.outcome
                             WHEN 'read' THEN t.text_page IS NOT NULL AND t.proposals = '[]'
                             WHEN 'blank' THEN t.text_page IS NULL AND t.proposals = '[]'
                             WHEN 'proposed' THEN t.text_page IS NULL AND t.proposals <> '[]'
                           END
                         END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'a page is read, blank or proposed to be masked' USING ERRCODE = 'check_violation';
  END IF;
  -- The object of a text is of its page alone: it goes with the page.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, outcome text, text_page jsonb)
              WHERE t.outcome = 'read'
                AND NOT EXISTS (SELECT FROM files.stored_object AS s
                                 WHERE s.firm_id = held.firm_id AND s.id = (t.text_page ->> 'object')::uuid
                                   AND s.practice_id = held.practice_id
                                   AND s.owner_type = 'text_page' AND s.owner_id = t.id)) THEN
    RAISE EXCEPTION 'a text has no object of its own' USING ERRCODE = 'check_violation';
  END IF;
  -- An area is of the page as it lies after its turn, whose sides are swapped on its side.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer, proposals jsonb)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
              CROSS JOIN jsonb_to_recordset(t.proposals) AS p (kind text, area jsonb)
              WHERE (p.kind IN ('cheque', 'card')
                     AND (p.area ->> 'left')::numeric + (p.area ->> 'width')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.height ELSE g.width END
                     AND (p.area ->> 'top')::numeric + (p.area ->> 'height')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.width ELSE g.height END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'what is proposed is not a cheque or a card within its page' USING ERRCODE = 'check_violation';
  END IF;

  -- The masks of a page move with it. The new one is there before the old one goes, and can lie
  -- where another one still does: that each area is masked once is asked when all of them moved.
  SET CONSTRAINTS files.page_mask_in_force_once DEFERRED;
  INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code,
                               marked_by, confirmed_by, confirmed_under, confirmed_at, replaces_id, state)
  SELECT m.firm_id, m.practice_id, m.page_id, false, moved.area, m.reason, m.proposed_by_code,
         m.marked_by, m.confirmed_by, m.confirmed_under, m.confirmed_at, m.id, m.state
    FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer)
    JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
    JOIN files.page_mask AS m ON m.firm_id = g.firm_id AND m.page_id = g.id
         AND m.state IN ('proposed', 'in_force') AND NOT m.whole_page
   CROSS JOIN LATERAL (
     SELECT files.area_turned(m.area, (t.turn - g.turn_corrected + 360) % 360,
                              CASE WHEN g.turn_corrected IN (90, 270) THEN g.height ELSE g.width END,
                              CASE WHEN g.turn_corrected IN (90, 270) THEN g.width ELSE g.height END)) AS moved (area)
   WHERE moved.area <> m.area;
  UPDATE files.page_mask AS m
     SET state = 'replaced'
   WHERE m.firm_id = held.firm_id AND m.state IN ('proposed', 'in_force')
     AND m.page_id IN (SELECT t.id FROM jsonb_to_recordset(pages) AS t (id uuid))
     AND EXISTS (SELECT FROM files.page_mask AS n WHERE n.firm_id = m.firm_id AND n.replaces_id = m.id);

  INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, state)
  SELECT held.firm_id, held.practice_id, t.id, false, p.area, p.kind, true, 'proposed'
    FROM jsonb_to_recordset(pages) AS t (id uuid, proposals jsonb)
   CROSS JOIN jsonb_to_recordset(t.proposals) AS p (kind text, area jsonb);

  UPDATE files.page AS g
     SET turn_corrected = t.turn,
         drawing_version = t.drawing_version,
         text_source = CASE t.outcome WHEN 'read' THEN 'scan' ELSE 'none' END,
         reading_confidence = (t.text_page ->> 'confidence')::numeric,
         mask_state = CASE t.outcome WHEN 'proposed' THEN 'proposed' ELSE g.mask_state END,
         -- What shows a cheque or a card stays one, and a card says more.
         page_kind = CASE
           WHEN g.page_kind = 'card' OR t.proposals @> '[{"kind": "card"}]' THEN 'card'
           WHEN g.page_kind = 'cheque' OR t.outcome = 'proposed' THEN 'cheque'
           WHEN t.outcome = 'blank' THEN 'blank_or_separator'
           ELSE g.page_kind END,
         -- The image that was kept of the page lies the old way. Its object stays.
         masked_image = CASE t.turn WHEN g.turn_corrected THEN g.masked_image END,
         image_hash = CASE t.turn WHEN g.turn_corrected THEN g.image_hash END,
         version = g.version + 1
    FROM jsonb_to_recordset(pages) AS t (
           id uuid, turn integer, drawing_version text, outcome text, text_page jsonb, proposals jsonb)
   WHERE g.firm_id = held.firm_id AND g.id = t.id;

  INSERT INTO files.text_page (id, firm_id, practice_id, page_id, content_hash, object, not_read_areas,
                               restricted_kind, is_protected)
  SELECT x.id, held.firm_id, held.practice_id, g.id, x.content_hash, x.object, x.not_read_areas,
         g.restricted_kind, g.is_protected
    FROM jsonb_to_recordset(pages) AS t (id uuid, text_page jsonb)
    JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
   CROSS JOIN jsonb_to_record(t.text_page) AS x (id uuid, object uuid, content_hash bytea, not_read_areas jsonb)
   WHERE t.text_page IS NOT NULL;

  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (proposals jsonb)
              WHERE t.proposals @> '[{"kind": "card"}]') THEN
    UPDATE files.part AS p
       SET state = 'held', reason = 'card_data', failed_attempts = 0, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    UPDATE files.received_file AS f
       SET state = 'held_unread', version = f.version + 1
     WHERE f.firm_id = held.firm_id AND f.id = held.received_file_id AND f.state IN ('sealed', 'to_be_sorted');
    outcome := 'held';
  ELSE
    SELECT v.* INTO earlier FROM files.text_version AS v
      WHERE v.firm_id = held.firm_id AND v.part_id = held.id
      ORDER BY v.version_number DESC LIMIT 1;
    text_version := uuidv7();
    INSERT INTO files.text_version (id, firm_id, practice_id, part_id, version_number, content_hash, made_by,
                                    reader_version, previous_id)
    SELECT text_version, held.firm_id, held.practice_id, held.id, coalesce(earlier.version_number, 0) + 1,
           r.content_hash, 'reading', r.reader_version, earlier.id
      FROM jsonb_to_record(reading) AS r (content_hash bytea, reader_version text);
    INSERT INTO files.text_version_page (text_version_id, page_id, text_page_id, raw_picture_hash, firm_id, practice_id)
    SELECT text_version, t.id, x.id, x.raw_picture_hash, held.firm_id, held.practice_id
      FROM jsonb_to_recordset(pages) AS t (id uuid, text_page jsonb)
     CROSS JOIN jsonb_to_record(t.text_page) AS x (id uuid, raw_picture_hash bytea)
     WHERE t.text_page IS NOT NULL;
    UPDATE files.part AS p
       SET state = 'ready', reason = NULL, failed_attempts = 0, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    outcome := 'ready';
  END IF;
  RETURN NEXT;
END
$$;

-- Lets a document go that is held for a card, once a person has decided on every mask that was
-- proposed: it is read again, with those that are in force.
CREATE FUNCTION files.read_release(part uuid) RETURNS TABLE (outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.part;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a document is let go only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = read_release.part
      FOR NO KEY UPDATE;
  -- The gate shows nobody what is held: it is asked who could open this document otherwise.
  IF files.part_visible(CASE held.state WHEN 'held' THEN 'ready' ELSE held.state END, held.file_state_ok,
                        held.restricted_kind, held.document_kind, held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a document is let go only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.state <> 'held' OR held.reason IS DISTINCT FROM 'card_data' THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = held.firm_id AND g.part_id = held.id
    ORDER BY g.id
      FOR NO KEY UPDATE;
  IF EXISTS (SELECT FROM files.page AS g
               JOIN files.page_mask AS m ON m.firm_id = g.firm_id AND m.page_id = g.id
              WHERE g.firm_id = held.firm_id AND g.part_id = held.id AND m.state = 'proposed') THEN
    outcome := 'not_now';
  ELSE
    UPDATE files.part AS p
       SET state = 'waiting', reason = 'reader_down', version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    outcome := 'released';
  END IF;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION files.read_begin(uuid), files.read_object(uuid), files.read_fail(uuid, text),
  files.read_store(uuid, jsonb), files.text_object_record(uuid, uuid, uuid, bigint, bytea, uuid) TO rcm_job_normal;
GRANT EXECUTE ON FUNCTION files.read_release(uuid) TO rcm_application;
-- migrate:down
