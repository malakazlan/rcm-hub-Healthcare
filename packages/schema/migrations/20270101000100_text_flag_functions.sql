-- owner: rcm_owner_files
-- migrate:up
-- Keeps what a reading found of every page, all of it or nothing: the words of the pages that
-- were read as one new version of the text, or what may be a cheque or a card as a mask that
-- waits for a person. With a card the document and its file are held, and have no version. What
-- the file says of a page and its picture does not show is a flag of the new version.
CREATE OR REPLACE FUNCTION files.read_store(part uuid, reading jsonb) RETURNS TABLE (outcome text, text_version uuid)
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
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (turn integer, outcome text, text_source text, text_page jsonb,
                                                         proposals jsonb, flags jsonb)
              WHERE (t.turn IN (0, 90, 180, 270)
                     AND CASE WHEN jsonb_typeof(t.proposals) = 'array' AND jsonb_typeof(t.flags) = 'array' THEN
                           CASE t.outcome
                             WHEN 'read' THEN t.text_page IS NOT NULL AND t.proposals = '[]'
                                              AND t.text_source IN ('text_layer', 'scan')
                                              AND jsonb_array_length(t.flags) <= 1
                             WHEN 'blank' THEN t.text_page IS NULL AND t.proposals = '[]'
                                               AND t.text_source IS NULL AND t.flags = '[]'
                             WHEN 'proposed' THEN t.text_page IS NULL AND t.proposals <> '[]'
                                                  AND t.text_source IS NULL AND t.flags = '[]'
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
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer, flags jsonb)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
              CROSS JOIN jsonb_array_elements(t.flags) AS f (flag)
              WHERE (CASE WHEN jsonb_typeof(f.flag) = 'object' THEN f.flag - '{kind,region}'::text[] = '{}' END
                     AND f.flag ->> 'kind' = 'hidden_or_differing_text'
                     AND (f.flag -> 'region' ->> 'left')::numeric + (f.flag -> 'region' ->> 'width')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.height ELSE g.width END
                     AND (f.flag -> 'region' ->> 'top')::numeric + (f.flag -> 'region' ->> 'height')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.width ELSE g.height END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'a flag of a page is not of its text and within it' USING ERRCODE = 'check_violation';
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
         text_source = coalesce(t.text_source, 'none'),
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
           id uuid, turn integer, drawing_version text, outcome text, text_source text, text_page jsonb,
           proposals jsonb)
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
    INSERT INTO files.text_flag (firm_id, practice_id, part_id, page_id, region, text_version_id, flag_kind, raised_by, state)
    SELECT held.firm_id, held.practice_id, held.id, t.id, f.region, text_version, f.kind, 'embedded_text_comparison', 'open'
      FROM jsonb_to_recordset(pages) AS t (id uuid, flags jsonb)
     CROSS JOIN jsonb_to_recordset(t.flags) AS f (kind text, region jsonb);
    UPDATE files.part AS p
       SET state = 'ready', reason = NULL, failed_attempts = 0, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    outcome := 'ready';
  END IF;
  RETURN NEXT;
END
$$;

-- The flags of a document that count now: those of the version of its text that is in force, and
-- those of none. A flag of an earlier version stays as it is.
CREATE FUNCTION files.flags_of(practice uuid, part uuid)
  RETURNS TABLE (id uuid, page uuid, region jsonb, flag_kind text, raised_by text, state text, decision text,
                 resolved_at timestamp with time zone)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  seen files.part;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'the flags of a document are told only to a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO seen FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = flags_of.part 
      AND p.practice_id IS NOT DISTINCT FROM flags_of.practice;
  IF files.part_visible(seen.state, seen.file_state_ok, seen.restricted_kind, seen.document_kind,
                        seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.view', seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'the flags of a document are told only to a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  SELECT f.id, f.page_id, f.region, f.flag_kind, f.raised_by, f.state, f.decision, f.resolved_at
    FROM files.text_flag AS f
    LEFT JOIN files.text_version_state AS s ON s.firm_id = f.firm_id AND s.text_version_id = f.text_version_id
   WHERE f.firm_id = seen.firm_id AND f.part_id = seen.id
     AND (f.text_version_id IS NULL OR s.state = 'current')
   ORDER BY f.id;
END
$$;

-- Keeps what a person decided on a flag, once, and tells of which practice the document is. What
-- the picture does not show as the file says it is confirmed against the picture, and no other
-- decision is taken yet.
CREATE FUNCTION files.flag_resolve(flag uuid, decision text) RETURNS TABLE (outcome text, practice uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  seen files.part;
  held files.text_flag;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a flag is resolved only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO seen FROM files.part AS p
    WHERE p.firm_id = firm
      AND p.id = (SELECT f.part_id FROM files.text_flag AS f WHERE f.firm_id = firm AND f.id = flag_resolve.flag);
  IF files.part_visible(seen.state, seen.file_state_ok, seen.restricted_kind, seen.document_kind,
                        seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a flag is resolved only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = firm
      AND g.id = (SELECT f.page_id FROM files.text_flag AS f WHERE f.firm_id = firm AND f.id = flag_resolve.flag)
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.text_flag AS f
    WHERE f.firm_id = firm AND f.id = flag_resolve.flag
      FOR NO KEY UPDATE;
  IF held.state <> 'open' THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  IF (held.flag_kind = 'hidden_or_differing_text' AND decision = 'confirmed_against_image') IS NOT TRUE THEN
    RAISE EXCEPTION 'flag_decision' USING ERRCODE = 'check_violation', CONSTRAINT = 'flag_decision';
  END IF;
  UPDATE files.text_flag AS f
     SET decision = flag_resolve.decision, resolved_by = platform.scope_account(), resolved_at = clock_timestamp(),
         state = 'resolved', version = f.version + 1
   WHERE f.firm_id = firm AND f.id = held.id;
  outcome := 'resolved';
  practice := seen.practice_id;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION files.flags_of(uuid, uuid), files.flag_resolve(uuid, text) TO rcm_application;
-- migrate:down
