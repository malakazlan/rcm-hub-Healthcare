-- owner: rcm_owner_tables
-- migrate:up
-- A page of a document, as the child that draws pages found it before the document was sealed.
CREATE TABLE files.page (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- That of its part, and empty where that one is.
  practice_id uuid,
  part_id uuid NOT NULL,
  -- Empty when that file has been erased.
  received_file_id uuid,
  -- Its place in the bytes that it is drawn from, which are those of the object of its part.
  file_page_number integer NOT NULL CONSTRAINT page_file_page_number CHECK (
    file_page_number BETWEEN 1 AND 2000),
  -- Its place in the part, which a split changes.
  part_page_number integer NOT NULL CONSTRAINT page_part_page_number CHECK (
    part_page_number BETWEEN 1 AND 2000),
  page_kind text CONSTRAINT page_page_kind CHECK (page_kind IN ('cheque', 'card', 'blank_or_separator')),
  -- The points that it is drawn at, before it is turned.
  width integer NOT NULL CONSTRAINT page_width CHECK (width >= 1),
  height integer NOT NULL CONSTRAINT page_height CHECK (height >= 1),
  -- Degrees: clockwise in quarters, then counter-clockwise with one decimal.
  turn_corrected integer NOT NULL DEFAULT 0 CONSTRAINT page_turn_corrected CHECK (
    turn_corrected IN (0, 90, 180, 270)),
  tilt_corrected numeric(4, 1) NOT NULL DEFAULT 0 CONSTRAINT page_tilt_corrected CHECK (
    tilt_corrected BETWEEN -45 AND 45),
  -- Of the child and of what it draws with: another one can draw other points.
  drawing_version text NOT NULL CONSTRAINT page_drawing_version CHECK (
    drawing_version ~ '^pd[0-9]+-pdfium[0-9.]+-pil[0-9.]+$' AND pg_catalog.length(drawing_version) <= 40),
  text_source text NOT NULL DEFAULT 'none' CONSTRAINT page_text_source CHECK (
    text_source IN ('text_layer', 'scan', 'none')),
  -- It waits for its second reading.
  is_read_once boolean NOT NULL DEFAULT false,
  reading_confidence numeric(4, 3) CONSTRAINT page_reading_confidence CHECK (
    reading_confidence BETWEEN 0 AND 1),
  mask_state text NOT NULL DEFAULT 'none' CONSTRAINT page_mask_state CHECK (
    mask_state IN ('none', 'proposed', 'in_force')),
  -- Both as its part has them.
  restricted_kind text CONSTRAINT page_restricted_kind CHECK (
    restricted_kind IN ('coverage_answer', 'insurer_contract', 'fee_schedule', 'schedule_confirmation')),
  is_protected boolean NOT NULL DEFAULT false,
  -- The one image of it that is kept, and the SHA-256 of that.
  masked_image uuid,
  image_hash bytea CONSTRAINT page_image_hash CHECK (pg_catalog.octet_length(image_hash) = 32),
  -- From then no mask of it can shrink or go.
  unmasked_destroyed_at timestamp with time zone,
  version integer NOT NULL DEFAULT 1 CONSTRAINT page_version CHECK (version > 0),
  CONSTRAINT page_size CHECK (width::bigint * height <= 100000000),
  CONSTRAINT page_image CHECK ((masked_image IS NULL) = (image_hash IS NULL)),
  CONSTRAINT page_of_firm UNIQUE (firm_id, id),
  CONSTRAINT page_number_once UNIQUE (firm_id, part_id, part_page_number),
  CONSTRAINT page_masked_image_once UNIQUE (firm_id, masked_image),
  CONSTRAINT page_practice_of_firm
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT page_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id),
  CONSTRAINT page_received_file
    FOREIGN KEY (firm_id, received_file_id) REFERENCES files.received_file (firm_id, id),
  CONSTRAINT page_masked_image
    FOREIGN KEY (firm_id, masked_image) REFERENCES files.stored_object (firm_id, id)
);
CREATE INDEX page_of_received_file ON files.page (firm_id, received_file_id);
ALTER TABLE files.page ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.page FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.page FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_update ON files.page FOR UPDATE TO rcm_owner_files USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.page TO rcm_owner_files;
GRANT INSERT ON files.page TO rcm_owner_files;
GRANT UPDATE (part_id, part_page_number, page_kind, turn_corrected, tilt_corrected, drawing_version, text_source, is_read_once, reading_confidence, mask_state, restricted_kind, is_protected, masked_image, image_hash, unmasked_destroyed_at, version) ON files.page TO rcm_owner_files;

-- What is covered of a page. A mask is changed by a row of its own that replaces it.
CREATE TABLE files.page_mask (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- That of its page, and empty where that one is.
  practice_id uuid,
  page_id uuid NOT NULL,
  whole_page boolean NOT NULL,
  -- {"left", "top", "width", "height"}: whole points of the page as it is drawn. Whether it lies
  -- within the page is for the function that writes it: a check reads no other row.
  area jsonb CONSTRAINT page_mask_area CHECK (
    area IS NULL
    OR (CASE WHEN pg_catalog.jsonb_typeof(area) = 'object' THEN
          CASE WHEN area - '{left,top,width,height}'::text[] = '{}'
                AND pg_catalog.jsonb_typeof(area -> 'left') = 'number'
                AND pg_catalog.jsonb_typeof(area -> 'top') = 'number'
                AND pg_catalog.jsonb_typeof(area -> 'width') = 'number'
                AND pg_catalog.jsonb_typeof(area -> 'height') = 'number'
               THEN (area ->> 'left')::numeric >= 0 AND (area ->> 'left')::numeric % 1 = 0
                AND (area ->> 'top')::numeric >= 0 AND (area ->> 'top')::numeric % 1 = 0
                AND (area ->> 'width')::numeric >= 1 AND (area ->> 'width')::numeric % 1 = 0
                AND (area ->> 'height')::numeric >= 1 AND (area ->> 'height')::numeric % 1 = 0
          END
        END) IS TRUE),
  reason text NOT NULL CONSTRAINT page_mask_reason CHECK (reason IN ('cheque', 'card')),
  proposed_by_code boolean NOT NULL,
  -- Who marked what code had missed.
  marked_by uuid,
  confirmed_by uuid,
  -- The permission that it was confirmed with.
  confirmed_under text CONSTRAINT page_mask_confirmed_under CHECK (
    confirmed_under IN ('file.classify.confirm', 'statement.sort')),
  confirmed_at timestamp with time zone,
  replaces_id uuid,
  -- What two people agreed to, where this mask is smaller than the one before it or is removed.
  change_request_id uuid,
  state text NOT NULL CONSTRAINT page_mask_state CHECK (
    state IN ('proposed', 'in_force', 'replaced', 'removed')),
  CONSTRAINT page_mask_whole_or_area CHECK (whole_page = (area IS NULL)),
  CONSTRAINT page_mask_proposed CHECK (proposed_by_code OR marked_by IS NOT NULL),
  CONSTRAINT page_mask_confirmed CHECK (
    (confirmed_by IS NULL) = (confirmed_at IS NULL)
    AND (confirmed_under IS NULL OR confirmed_by IS NOT NULL)),
  -- By a confirmation, by the hand of a person, or of the whole page when nobody came to it.
  CONSTRAINT page_mask_in_force CHECK (
    state <> 'in_force' OR confirmed_by IS NOT NULL OR NOT proposed_by_code OR whole_page),
  CONSTRAINT page_mask_of_firm UNIQUE (firm_id, id),
  CONSTRAINT page_mask_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT page_mask_page
    FOREIGN KEY (firm_id, page_id) REFERENCES files.page (firm_id, id),
  CONSTRAINT page_mask_marked_by
    FOREIGN KEY (firm_id, marked_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT page_mask_confirmed_by
    FOREIGN KEY (firm_id, confirmed_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT page_mask_replaces
    FOREIGN KEY (firm_id, replaces_id) REFERENCES files.page_mask (firm_id, id)
);
-- The whole page is an area too.
CREATE UNIQUE INDEX page_mask_in_force_once ON files.page_mask (firm_id, page_id, area) NULLS NOT DISTINCT
  WHERE state = 'in_force';
CREATE INDEX page_mask_of_page ON files.page_mask (firm_id, page_id) WHERE state <> 'replaced';
CREATE INDEX page_mask_replaced ON files.page_mask (firm_id, replaces_id);
CREATE INDEX page_mask_of_change_request ON files.page_mask (firm_id, change_request_id);
ALTER TABLE files.page_mask ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.page_mask FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.page_mask FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_update ON files.page_mask FOR UPDATE TO rcm_owner_files USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.page_mask TO rcm_owner_files;
GRANT INSERT ON files.page_mask TO rcm_owner_files;
GRANT UPDATE (state, confirmed_by, confirmed_under, confirmed_at, change_request_id) ON files.page_mask TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('page', true);

-- The owner replaces two of its functions in the next file, and the file after it takes the
-- right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
