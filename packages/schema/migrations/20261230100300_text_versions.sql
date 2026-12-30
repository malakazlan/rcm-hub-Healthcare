-- owner: rcm_owner_tables
-- migrate:up
-- One reading of a document, or a correction of one. Which of them is in force is a row of its
-- own: a version never changes.
CREATE TABLE files.text_version (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  part_id uuid NOT NULL,
  version_number integer NOT NULL CONSTRAINT text_version_version_number CHECK (version_number >= 1),
  -- Keyed, over the hashes of its pages in their order: the version of the key, then the hash.
  content_hash bytea NOT NULL CONSTRAINT text_version_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 33),
  made_by text NOT NULL CONSTRAINT text_version_made_by CHECK (made_by IN ('reading', 'correction')),
  -- Of the child, its engine and its models: another one can read other words.
  reader_version text NOT NULL CONSTRAINT text_version_reader_version CHECK (
    reader_version ~ '^rd[0-9]+-tess[0-9.]+-eng[0-9a-f]{8}-osd[0-9a-f]{8}$'
    AND pg_catalog.length(reader_version) <= 40),
  corrected_by uuid,
  made_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  previous_id uuid,
  CONSTRAINT text_version_corrected CHECK ((made_by = 'correction') = (corrected_by IS NOT NULL)),
  CONSTRAINT text_version_of_firm UNIQUE (firm_id, id),
  CONSTRAINT text_version_number_once UNIQUE (firm_id, part_id, version_number),
  CONSTRAINT text_version_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT text_version_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id),
  CONSTRAINT text_version_corrected_by
    FOREIGN KEY (firm_id, corrected_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT text_version_previous
    FOREIGN KEY (firm_id, previous_id) REFERENCES files.text_version (firm_id, id)
);
ALTER TABLE files.text_version ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.text_version FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.text_version FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.text_version TO rcm_owner_files;
GRANT INSERT ON files.text_version TO rcm_owner_files;

-- Which version of the text of a document is in force. The trigger below is all that writes it.
CREATE TABLE files.text_version_state (
  text_version_id uuid NOT NULL,
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  part_id uuid NOT NULL,
  state text NOT NULL CONSTRAINT text_version_state_state CHECK (state IN ('current', 'superseded')),
  changed_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (firm_id, text_version_id),
  CONSTRAINT text_version_state_version
    FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version (firm_id, id),
  CONSTRAINT text_version_state_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT text_version_state_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id)
);
CREATE UNIQUE INDEX text_version_state_current_once ON files.text_version_state (firm_id, part_id)
  WHERE state = 'current';
ALTER TABLE files.text_version_state ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.text_version_state FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.text_version_state FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_update ON files.text_version_state FOR UPDATE TO rcm_owner_files USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.text_version_state TO rcm_owner_files;
GRANT INSERT ON files.text_version_state TO rcm_owner_files;
GRANT UPDATE (state, changed_at) ON files.text_version_state TO rcm_owner_files;

-- The words of one page as one reading found them. The words are in the object.
CREATE TABLE files.text_page (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  page_id uuid NOT NULL,
  -- Keyed, over the bytes of the object before they are sealed.
  content_hash bytea NOT NULL CONSTRAINT text_page_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 33),
  object uuid NOT NULL,
  -- Ink that no word stands for: [{"left", "top", "width", "height"}] in whole points of the
  -- page as it is drawn. As many have to be right as there are.
  not_read_areas jsonb CONSTRAINT text_page_not_read_areas CHECK (
    not_read_areas IS NULL
    OR (CASE WHEN pg_catalog.jsonb_typeof(not_read_areas) = 'array' THEN
          pg_catalog.jsonb_array_length(not_read_areas) <= 500
          AND pg_catalog.jsonb_array_length(not_read_areas) = pg_catalog.jsonb_array_length(
            pg_catalog.jsonb_path_query_array(not_read_areas, 'strict $[*] ? (
              @.left >= 0 && @.left.floor() == @.left && @.top >= 0 && @.top.floor() == @.top
              && @.width >= 1 && @.width.floor() == @.width
              && @.height >= 1 && @.height.floor() == @.height
              && !exists(@.keyvalue() ? (@.key != "left" && @.key != "top" && @.key != "width" && @.key != "height")))'))
        END) IS TRUE),
  -- Both as its page has them.
  restricted_kind text CONSTRAINT text_page_restricted_kind CHECK (
    restricted_kind IN ('coverage_answer', 'insurer_contract', 'fee_schedule', 'schedule_confirmation')),
  is_protected boolean NOT NULL DEFAULT false,
  CONSTRAINT text_page_of_firm UNIQUE (firm_id, id),
  CONSTRAINT text_page_object_once UNIQUE (firm_id, object),
  CONSTRAINT text_page_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT text_page_page
    FOREIGN KEY (firm_id, page_id) REFERENCES files.page (firm_id, id),
  CONSTRAINT text_page_object
    FOREIGN KEY (firm_id, object) REFERENCES files.stored_object (firm_id, id)
);
CREATE INDEX text_page_of_page ON files.text_page (firm_id, page_id);
ALTER TABLE files.text_page ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.text_page FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.text_page FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.text_page TO rcm_owner_files;
GRANT INSERT ON files.text_page TO rcm_owner_files;

-- The pages of a version, each with the text that it has there.
CREATE TABLE files.text_version_page (
  text_version_id uuid NOT NULL,
  page_id uuid NOT NULL,
  text_page_id uuid NOT NULL,
  -- The SHA-256 of the picture that was read, with what is masked blanked.
  raw_picture_hash bytea NOT NULL CONSTRAINT text_version_page_raw_picture_hash CHECK (
    pg_catalog.octet_length(raw_picture_hash) = 32),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  PRIMARY KEY (firm_id, text_version_id, page_id),
  CONSTRAINT text_version_page_version
    FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version (firm_id, id),
  CONSTRAINT text_version_page_page
    FOREIGN KEY (firm_id, page_id) REFERENCES files.page (firm_id, id),
  CONSTRAINT text_version_page_text
    FOREIGN KEY (firm_id, text_page_id) REFERENCES files.text_page (firm_id, id),
  CONSTRAINT text_version_page_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id)
);
CREATE INDEX text_version_page_of_text ON files.text_version_page (firm_id, text_page_id);
CREATE INDEX text_version_page_of_page ON files.text_version_page (firm_id, page_id);
ALTER TABLE files.text_version_page ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.text_version_page FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.text_version_page FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.text_version_page TO rcm_owner_files;
GRANT INSERT ON files.text_version_page TO rcm_owner_files;

-- That a person looked at a word that was read and called it right.
CREATE TABLE files.confirmed_word (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  text_version_id uuid NOT NULL,
  page_id uuid NOT NULL,
  -- The number of the word on its page.
  word_identifier integer NOT NULL CONSTRAINT confirmed_word_word_identifier CHECK (word_identifier >= 1),
  confirmed_by uuid NOT NULL,
  confirmed_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT confirmed_word_once UNIQUE (firm_id, text_version_id, page_id, word_identifier),
  CONSTRAINT confirmed_word_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT confirmed_word_version
    FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version (firm_id, id),
  CONSTRAINT confirmed_word_page
    FOREIGN KEY (firm_id, page_id) REFERENCES files.page (firm_id, id),
  CONSTRAINT confirmed_word_confirmed_by
    FOREIGN KEY (firm_id, confirmed_by) REFERENCES identity.account (firm_id, id)
);
ALTER TABLE files.confirmed_word ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.confirmed_word FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.confirmed_word FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.confirmed_word TO rcm_owner_files;
GRANT INSERT ON files.confirmed_word TO rcm_owner_files;

-- A new version is the one in force, and the one before it is not any more. It runs with the
-- rights of whoever inserts the version, which are those of the owner of files.
CREATE FUNCTION files.text_version_in_force() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE files.text_version_state AS s
     SET state = 'superseded', changed_at = clock_timestamp()
   WHERE s.firm_id = NEW.firm_id AND s.part_id = NEW.part_id AND s.state = 'current';
  INSERT INTO files.text_version_state (text_version_id, firm_id, practice_id, part_id, state)
  VALUES (NEW.id, NEW.firm_id, NEW.practice_id, NEW.part_id, 'current');
  RETURN NULL;
END
$$;
-- Not ENABLE ALWAYS: the check of the catalogue reads that as switched off, and no role of ours
-- may set the mode of a replica.
CREATE TRIGGER text_version_in_force AFTER INSERT ON files.text_version
  FOR EACH ROW EXECUTE FUNCTION files.text_version_in_force();

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('text_version', true);

-- The owner makes its functions in the next file, and the file after it takes the right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
