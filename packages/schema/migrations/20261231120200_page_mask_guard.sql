-- owner: rcm_owner_tables
-- migrate:up
-- What one person may do to a mask of a page, whoever writes the row (FR-P4-145, FR-P4-148). A
-- mask is kept as it was written: another area is another row, which names the one it replaces
-- and is written before that one is replaced. Less than a confirmed mask, and none, needs the
-- request that two people agreed to, one for each; on a page whose unmasked images are gone
-- neither is had. A proposal that a mask in force covers already goes without one.
--
-- A step that turns a page moves its masks first and says after that how the page is turned.
CREATE FUNCTION files.page_mask_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The mask that is replaced, and the one in its place.
  was files.page_mask;
  next files.page_mask;
  held files.page;
  is_destroyed boolean;
  covers boolean;
  is_turned boolean;
  right_side numeric;
  lower_side numeric;
  seen_width integer;
  seen_height integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.firm_id, NEW.practice_id, NEW.page_id, NEW.whole_page, NEW.area, NEW.reason,
        NEW.proposed_by_code, NEW.marked_by, NEW.replaces_id)
         IS DISTINCT FROM (OLD.firm_id, OLD.practice_id, OLD.page_id, OLD.whole_page, OLD.area, OLD.reason,
                           OLD.proposed_by_code, OLD.marked_by, OLD.replaces_id) THEN
      RAISE EXCEPTION 'page_mask_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_kept';
    END IF;
    -- Who confirmed it is said once, and a request is written with what it is for.
    IF (OLD.confirmed_by IS NOT NULL
        AND (NEW.confirmed_by, NEW.confirmed_under, NEW.confirmed_at)
              IS DISTINCT FROM (OLD.confirmed_by, OLD.confirmed_under, OLD.confirmed_at))
       OR (NEW.state = OLD.state AND NEW.change_request_id IS DISTINCT FROM OLD.change_request_id) THEN
      RAISE EXCEPTION 'page_mask_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_kept';
    END IF;
    IF NEW.state = OLD.state THEN
      RETURN NEW;
    END IF;
    IF (OLD.state, NEW.state) NOT IN (('proposed', 'in_force'), ('proposed', 'replaced'), ('proposed', 'removed'),
                                      ('in_force', 'replaced'), ('in_force', 'removed')) THEN
      RAISE EXCEPTION 'page_mask_state' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_state';
    END IF;
    IF NEW.state = 'in_force' THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.replaces_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT g.* INTO held FROM files.page AS g WHERE g.firm_id = NEW.firm_id AND g.id = NEW.page_id;
  is_destroyed := held.unmasked_destroyed_at IS NOT NULL;
  IF TG_OP = 'UPDATE' AND NEW.state = 'removed' THEN
    IF OLD.state = 'proposed'
       AND EXISTS (SELECT FROM files.page_mask AS m
                    WHERE m.firm_id = OLD.firm_id AND m.page_id = OLD.page_id AND m.state = 'in_force'
                      AND (m.whole_page
                           OR ((m.area ->> 'left')::numeric <= (OLD.area ->> 'left')::numeric
                               AND (m.area ->> 'top')::numeric <= (OLD.area ->> 'top')::numeric
                               AND (m.area ->> 'left')::numeric + (m.area ->> 'width')::numeric
                                     >= (OLD.area ->> 'left')::numeric + (OLD.area ->> 'width')::numeric
                               AND (m.area ->> 'top')::numeric + (m.area ->> 'height')::numeric
                                     >= (OLD.area ->> 'top')::numeric + (OLD.area ->> 'height')::numeric))) THEN
      RETURN NEW;
    END IF;
    IF is_destroyed THEN
      RAISE EXCEPTION 'page_mask_destroyed_page'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_destroyed_page';
    END IF;
    IF NEW.change_request_id IS NULL OR NEW.change_request_id IS NOT DISTINCT FROM OLD.change_request_id THEN
      RAISE EXCEPTION 'page_mask_removal_needs_change_request'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_removal_needs_change_request';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    next := NEW;
    SELECT m.* INTO was FROM files.page_mask AS m
     WHERE m.firm_id = NEW.firm_id AND m.id = NEW.replaces_id AND m.page_id = NEW.page_id
       AND m.state IN ('proposed', 'in_force');
    IF was.id IS NULL THEN
      RAISE EXCEPTION 'no mask of the page to replace: constraint "page_mask_replaces"'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_replaces';
    END IF;
  ELSE
    was := OLD;
    SELECT m.* INTO next FROM files.page_mask AS m
     WHERE m.firm_id = OLD.firm_id AND m.replaces_id = OLD.id AND m.state IN ('proposed', 'in_force')
     ORDER BY m.state = 'in_force' DESC, m.id LIMIT 1;
  END IF;
  covers := (next.whole_page
            OR ((next.area ->> 'left')::numeric <= (was.area ->> 'left')::numeric
                AND (next.area ->> 'top')::numeric <= (was.area ->> 'top')::numeric
                AND (next.area ->> 'left')::numeric + (next.area ->> 'width')::numeric
                      >= (was.area ->> 'left')::numeric + (was.area ->> 'width')::numeric
                AND (next.area ->> 'top')::numeric + (next.area ->> 'height')::numeric
                      >= (was.area ->> 'top')::numeric + (was.area ->> 'height')::numeric)) IS TRUE;
  -- A step that turns a page turns its masks with it: each keeps its size. One with its sides as
  -- they were lies in the page as it is seen, and one with its sides exchanged in a page whose
  -- sides are exchanged as well, which it is to become.
  right_side := (next.area ->> 'left')::numeric + (next.area ->> 'width')::numeric;
  lower_side := (next.area ->> 'top')::numeric + (next.area ->> 'height')::numeric;
  IF held.turn_corrected IN (90, 270) THEN
    seen_width := held.height;
    seen_height := held.width;
  ELSE
    seen_width := held.width;
    seen_height := held.height;
  END IF;
  is_turned := platform.scope_kind() = 'job'
               AND (((next.area -> 'width', next.area -> 'height') = (was.area -> 'width', was.area -> 'height')
                     AND right_side <= seen_width AND lower_side <= seen_height)
                    OR ((next.area -> 'width', next.area -> 'height') = (was.area -> 'height', was.area -> 'width')
                        AND right_side <= seen_height AND lower_side <= seen_width));

  -- In its place stands a mask in force. A proposal that is turned stays a proposal.
  IF TG_OP = 'UPDATE'
     AND (next.state = 'in_force' OR (next.state = 'proposed' AND was.state = 'proposed' AND is_turned)) IS NOT TRUE THEN
    RAISE EXCEPTION 'page_mask_removal_needs_change_request'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_removal_needs_change_request';
  END IF;
  IF covers THEN
    RETURN NEW;
  END IF;
  IF is_destroyed THEN
    RAISE EXCEPTION 'page_mask_destroyed_page'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_destroyed_page';
  END IF;
  -- What code proposed and nobody has confirmed is corrected by one person, to less as well.
  IF (was.state = 'proposed' OR is_turned
      OR (next.change_request_id IS NOT NULL
          AND next.change_request_id IS DISTINCT FROM was.change_request_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'page_mask_smaller_needs_change_request'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_smaller_needs_change_request';
  END IF;
  RETURN NEW;
END
$$;
-- It fires for the owner of the functions as for everybody. It is not ENABLE ALWAYS: that differs
-- in a session of a replica alone, which no role may make its own, and the check of the catalogue
-- takes a trigger that is not enabled in the ordinary way for one that is switched off.
CREATE TRIGGER page_mask_guard BEFORE INSERT OR UPDATE ON files.page_mask
  FOR EACH ROW EXECUTE FUNCTION files.page_mask_guard();
-- migrate:down
