-- owner: rcm_owner_files
-- migrate:up
-- The masks that one person sets on a page (FR-P4-142, FR-P4-148, SR-P4-029). What may become of a
-- mask is what its guard says; who may see the page, and decide on it, is said here. A page that
-- its caller may not see has one answer with one that is not there.

-- Whether an area lies within a page as it is seen: turned by a quarter, its height is its width.
CREATE FUNCTION files.area_in_page(held files.page, area jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ((area ->> 'left')::numeric + (area ->> 'width')::numeric
            <= CASE WHEN held.turn_corrected IN (90, 270) THEN held.height ELSE held.width END
          AND (area ->> 'top')::numeric + (area ->> 'height')::numeric
            <= CASE WHEN held.turn_corrected IN (90, 270) THEN held.width ELSE held.height END) IS TRUE
$$;

-- The gate of the documents, for one who confirms masks: to them alone a document that is held for
-- a card is shown too, since its mask is what it waits for (FR-P4-145). One that is held for
-- anything else is not.
CREATE FUNCTION files.mask_part_visible(held files.part) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT files.part_visible(
           CASE WHEN held.state = 'held' AND held.reason = 'card_data'
                     AND platform.scope_reaches('file.classify.confirm', held.practice_id)
                THEN 'waiting' ELSE held.state END,
           held.file_state_ok, held.restricted_kind, held.document_kind, held.practice_id)
$$;

-- Refuses whoever may not set a mask in the practice, and a page that is not of it or that they
-- may not see.
CREATE FUNCTION files.mask_allowed(practice uuid, held files.part) RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a mask is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.practice_id IS DISTINCT FROM practice OR files.mask_part_visible(held) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a mask is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A page whose masks its caller may change, held until the transaction ends: its document first
-- and then the page, in the one lock order (record 055).
CREATE FUNCTION files.mask_page(practice uuid, page uuid) RETURNS files.page
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  part constant files.part := files.kind_held((
    SELECT g.part_id FROM files.page AS g WHERE g.firm_id = platform.scope_firm() AND g.id = mask_page.page));
  held files.page;
BEGIN
  PERFORM files.mask_allowed(practice, part);
  SELECT g.* INTO held FROM files.page AS g
    WHERE g.firm_id = part.firm_id AND g.part_id = part.id AND g.id = mask_page.page
      FOR NO KEY UPDATE;
  -- It was moved to another document in between.
  IF held.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  RETURN held;
END
$$;

-- A mask of a page that is held, in the state that an act starts from.
CREATE FUNCTION files.mask_of(held files.page, mask uuid, state text) RETURNS files.page_mask
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  found files.page_mask;
BEGIN
  SELECT m.* INTO found FROM files.page_mask AS m
    WHERE m.firm_id = held.firm_id AND m.page_id = held.id AND m.id = mask_of.mask;
  IF found.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF found.state <> mask_of.state THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  RETURN found;
END
$$;

-- Puts a mask in force by the hand of the person of the scope, and moves the one that it replaces.
CREATE FUNCTION files.mask_put(held files.page, reason text, whole_page boolean, area jsonb, replaces uuid)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  made uuid;
BEGIN
  IF area IS NOT NULL AND NOT files.area_in_page(held, area) THEN
    RAISE EXCEPTION 'page_mask_area_outside'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_area_outside';
  END IF;
  INSERT INTO files.page_mask AS m
         (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, marked_by,
          confirmed_by, confirmed_under, confirmed_at, replaces_id, state)
  VALUES (held.firm_id, held.practice_id, held.id, mask_put.whole_page, mask_put.area, mask_put.reason, false,
          platform.scope_account(), platform.scope_account(), 'file.classify.confirm', clock_timestamp(),
          mask_put.replaces, 'in_force')
  RETURNING m.id INTO made;
  UPDATE files.page_mask AS m SET state = 'replaced'
   WHERE m.firm_id = held.firm_id AND m.id = mask_put.replaces;
  RETURN made;
END
$$;

-- What a page says of its masks once one was put in force. The image that it kept covers less than
-- they do now, so it is served no more: the page lets go of it, and its object is discarded, whose
-- names are for whoever removes the bytes after the commit. Where the unmasked images are gone
-- that image is all that is left of the page, and its object stays.
CREATE FUNCTION files.mask_settle(held files.page, done uuid) RETURNS TABLE (
  mask uuid, reason text, whole_page boolean, mask_state text,
  object_practice uuid, object_token uuid, key_reference uuid
)
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  SELECT m.id, m.reason, m.whole_page,
         CASE WHEN EXISTS (SELECT FROM files.page_mask AS o
                            WHERE o.firm_id = held.firm_id AND o.page_id = held.id AND o.state = 'proposed')
              THEN 'proposed' ELSE 'in_force' END
    INTO mask, reason, whole_page, mask_state
    FROM files.page_mask AS m WHERE m.firm_id = held.firm_id AND m.id = done;
  UPDATE files.page AS g
     SET mask_state = mask_settle.mask_state, masked_image = NULL, image_hash = NULL, version = g.version + 1
   WHERE g.firm_id = held.firm_id AND g.id = held.id;
  IF held.unmasked_destroyed_at IS NULL THEN
    UPDATE files.stored_object AS s SET state = 'discarded'
     WHERE s.firm_id = held.firm_id AND s.id = held.masked_image AND s.state = 'stored'
    RETURNING s.practice_id, s.object_token, s.key_reference INTO object_practice, object_token, key_reference;
  END IF;
  RETURN NEXT;
END
$$;

-- Whether one mask covers all that another does, as the guard measures it. The guard has another
-- owner, and no owner runs a function of another one with its own rights.
CREATE FUNCTION files.mask_covers(whole boolean, area jsonb, other_whole boolean, other jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT (whole
          OR (NOT other_whole
              AND (area ->> 'left')::numeric <= (other ->> 'left')::numeric
              AND (area ->> 'top')::numeric <= (other ->> 'top')::numeric
              AND (area ->> 'left')::numeric + (area ->> 'width')::numeric
                    >= (other ->> 'left')::numeric + (other ->> 'width')::numeric
              AND (area ->> 'top')::numeric + (area ->> 'height')::numeric
                    >= (other ->> 'top')::numeric + (other ->> 'height')::numeric)) IS TRUE
$$;

-- The mask in force that makes a proposal needless: the proposal is covered, and so is the area
-- wanted in its place, by the mask that is given. Null where one of them is not.
CREATE FUNCTION files.mask_in_place(proposed files.page_mask, whole boolean, area jsonb) RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id FROM files.page_mask AS m
   WHERE m.firm_id = proposed.firm_id AND m.page_id = proposed.page_id AND m.state = 'in_force'
     AND files.mask_covers(m.whole_page, m.area, mask_in_place.whole, mask_in_place.area)
     AND EXISTS (SELECT FROM files.page_mask AS o
                  WHERE o.firm_id = proposed.firm_id AND o.page_id = proposed.page_id AND o.state = 'in_force'
                    AND files.mask_covers(o.whole_page, o.area, proposed.whole_page, proposed.area))
   ORDER BY m.id LIMIT 1
$$;

-- Takes a proposal away that a mask in force has made needless, and gives that mask.
CREATE FUNCTION files.mask_drop(proposed files.page_mask, in_place uuid) RETURNS uuid
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE files.page_mask AS m SET state = 'removed' WHERE m.firm_id = proposed.firm_id AND m.id = proposed.id
  RETURNING in_place
$$;

-- Marks what code missed, at any time.
CREATE FUNCTION files.mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb) RETURNS TABLE (
  mask uuid, reason text, whole_page boolean, mask_state text,
  object_practice uuid, object_token uuid, key_reference uuid
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
BEGIN
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, why, whole, area, NULL));
END
$$;

-- Puts a proposed mask in force as it is, or gives the one in force that covers it already.
CREATE FUNCTION files.mask_confirm(practice uuid, page uuid, proposal uuid) RETURNS TABLE (
  mask uuid, reason text, whole_page boolean, mask_state text,
  object_practice uuid, object_token uuid, key_reference uuid
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  proposed constant files.page_mask := files.mask_of(held, proposal, 'proposed');
  in_place constant uuid := files.mask_in_place(proposed, proposed.whole_page, proposed.area);
BEGIN
  IF in_place IS NOT NULL THEN
    RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_drop(proposed, in_place));
    RETURN;
  END IF;
  UPDATE files.page_mask AS m
     SET state = 'in_force', confirmed_by = platform.scope_account(),
         confirmed_under = 'file.classify.confirm', confirmed_at = clock_timestamp()
   WHERE m.firm_id = held.firm_id AND m.id = proposed.id;
  RETURN QUERY SELECT * FROM files.mask_settle(held, proposed.id);
END
$$;

-- Puts another area in the place of a proposed one, which can be less. Where masks in force cover
-- both, there is nothing to put.
CREATE FUNCTION files.mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb) RETURNS TABLE (
  mask uuid, reason text, whole_page boolean, mask_state text,
  object_practice uuid, object_token uuid, key_reference uuid
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  proposed constant files.page_mask := files.mask_of(held, proposal, 'proposed');
  in_place constant uuid := files.mask_in_place(proposed, whole, area);
BEGIN
  IF in_place IS NOT NULL THEN
    RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_drop(proposed, in_place));
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, proposed.reason, whole, area, proposed.id));
END
$$;

-- Puts an area that covers more in the place of one in force. That it covers all of it, the guard
-- asks.
CREATE FUNCTION files.mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb) RETURNS TABLE (
  mask uuid, reason text, whole_page boolean, mask_state text,
  object_practice uuid, object_token uuid, key_reference uuid
)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  in_force constant files.page_mask := files.mask_of(held, smaller, 'in_force');
BEGIN
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, in_force.reason, whole, area, in_force.id));
END
$$;

-- The masks of a page that are proposed or in force, for whoever may set them.
CREATE FUNCTION files.masks_of(practice uuid, page uuid) RETURNS TABLE (
  id uuid, state text, reason text, whole_page boolean, area jsonb, proposed_by_code boolean,
  confirmed_at timestamp with time zone
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  part files.part;
BEGIN
  SELECT p.* INTO part FROM files.page AS g
    JOIN files.part AS p ON p.firm_id = g.firm_id AND p.id = g.part_id
   WHERE g.firm_id = platform.scope_firm() AND g.id = masks_of.page;
  PERFORM files.mask_allowed(masks_of.practice, part);
  RETURN QUERY
  SELECT m.id, m.state, m.reason, m.whole_page, m.area, m.proposed_by_code, m.confirmed_at
    FROM files.page_mask AS m
   WHERE m.firm_id = part.firm_id AND m.page_id = masks_of.page AND m.state IN ('proposed', 'in_force')
   ORDER BY m.id;
END
$$;

GRANT EXECUTE ON FUNCTION
  files.mask_mark(uuid, uuid, text, boolean, jsonb),
  files.mask_confirm(uuid, uuid, uuid),
  files.mask_correct(uuid, uuid, uuid, boolean, jsonb),
  files.mask_enlarge(uuid, uuid, uuid, boolean, jsonb),
  files.masks_of(uuid, uuid)
  TO rcm_application;
-- migrate:down
