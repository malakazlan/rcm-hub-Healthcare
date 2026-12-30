-- owner: rcm_owner_files
-- migrate:up
-- What the picture of a page is made of, for a member of the staff who may see its document
-- (SR-P4-029, FR-P4-142). The owner sees the rows of the whole firm: the conditions below are
-- the wall, and which document a caller may see is what `files.part_visible` says. Whether the
-- caller may see a mask that is only proposed is told beside it. Nothing says what kind of file
-- the content of an archive is.
CREATE FUNCTION files.page_open(page uuid) RETURNS TABLE (
  practice_id uuid, part_id uuid, file_page_number integer, width integer, height integer,
  turn_corrected integer, tilt_corrected numeric, drawing_version text, mask_state text,
  masked_image uuid, image_hash bytea, unmasked_destroyed_at timestamp with time zone,
  version integer, restricted_kind text, object uuid, file_kind text, masks jsonb, may_confirm boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT g.practice_id, g.part_id, g.file_page_number, g.width, g.height, g.turn_corrected,
         g.tilt_corrected, g.drawing_version, g.mask_state, g.masked_image, g.image_hash,
         g.unmasked_destroyed_at, g.version, p.restricted_kind, p.object,
         CASE WHEN f.file_kind <> 'zip' THEN f.file_kind END,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'whole_page', m.whole_page, 'area', m.area)
                                    ORDER BY m.id), '[]')
            FROM files.page_mask AS m
           WHERE m.firm_id = g.firm_id AND m.page_id = g.id AND m.state = 'in_force'),
         coalesce(platform.scope_reaches('file.classify.confirm', p.practice_id), false)
    FROM files.page AS g
    JOIN files.part AS p ON p.firm_id = g.firm_id AND p.id = g.part_id
    LEFT JOIN files.received_file AS f ON f.firm_id = p.firm_id AND f.id = p.received_file_id
   WHERE g.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND g.id = page_open.page
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;

-- Keeps the masked picture of a page as its one image (FR-P4-144). Its version says that no
-- mask, turn or tilt of the page has changed since the picture was drawn: a picture under an
-- older and smaller mask would show for good what the new one covers.
CREATE FUNCTION files.page_keep_masked(page uuid, version integer, object uuid, image_hash bytea)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  practice uuid;
  kept integer;
BEGIN
  SELECT o.practice_id INTO practice FROM files.page_open(page_keep_masked.page) AS o;
  -- The image of another record would be lost when that one is erased.
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM files.stored_object AS s
     WHERE s.firm_id = platform.scope_firm() AND s.id = page_keep_masked.object
       AND s.practice_id IS NOT DISTINCT FROM practice
       AND s.owner_type = 'page' AND s.owner_id = page_keep_masked.page
       AND s.state = 'stored' AND s.content_hash = page_keep_masked.image_hash) THEN
    RAISE EXCEPTION 'the image is not of the page' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- A change that is under way is waited for, and the version is looked at after it.
  UPDATE files.page AS g
     SET masked_image = page_keep_masked.object, image_hash = page_keep_masked.image_hash,
         version = g.version + 1
   WHERE g.firm_id = platform.scope_firm() AND g.id = page_keep_masked.page
     AND g.version = page_keep_masked.version AND g.mask_state = 'in_force' AND g.masked_image IS NULL
  RETURNING g.version INTO kept;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the page is not as it was drawn' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN kept;
END
$$;

GRANT EXECUTE ON FUNCTION
  files.page_open(uuid),
  files.page_keep_masked(uuid, integer, uuid, bytea)
  TO rcm_application;
-- migrate:down
