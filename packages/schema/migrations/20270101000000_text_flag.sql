-- owner: rcm_owner_tables
-- migrate:up
-- What a person has to look at on a document before its text is relied on, and what they decided.
CREATE TABLE files.text_flag (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  part_id uuid NOT NULL,
  -- Where it is of one page, that page, and the place on it: whole points of the page as it lies
  -- after its turn. Whether it lies within the page is for whoever writes it.
  page_id uuid,
  region jsonb CONSTRAINT text_flag_region CHECK (
    region IS NULL
    OR (CASE WHEN pg_catalog.jsonb_typeof(region) = 'object' THEN
          CASE WHEN region - '{left,top,width,height}'::text[] = '{}'
                AND pg_catalog.jsonb_typeof(region -> 'left') = 'number'
                AND pg_catalog.jsonb_typeof(region -> 'top') = 'number'
                AND pg_catalog.jsonb_typeof(region -> 'width') = 'number'
                AND pg_catalog.jsonb_typeof(region -> 'height') = 'number'
               THEN (region ->> 'left')::numeric >= 0 AND (region ->> 'left')::numeric % 1 = 0
                AND (region ->> 'top')::numeric >= 0 AND (region ->> 'top')::numeric % 1 = 0
                AND (region ->> 'width')::numeric >= 1 AND (region ->> 'width')::numeric % 1 = 0
                AND (region ->> 'height')::numeric >= 1 AND (region ->> 'height')::numeric % 1 = 0
          END
        END) IS TRUE),
  -- The version of the text that it is about, if it is about one.
  text_version_id uuid,
  flag_kind text NOT NULL CONSTRAINT text_flag_flag_kind CHECK (
    flag_kind IN ('hidden_or_differing_text', 'several_patients', 'failed_validation')),
  raised_by text NOT NULL CONSTRAINT text_flag_raised_by CHECK (
    raised_by IN ('page_analysis', 'embedded_text_comparison', 'other_patient_scan', 'validation')),
  hit_kind text CONSTRAINT text_flag_hit_kind CHECK (
    hit_kind IN ('strong_identifier', 'two_weak_identifiers', 'unknown_person', 'not_reliably_readable')),
  permitted_patient_id uuid,
  decision text CONSTRAINT text_flag_decision CHECK (
    decision IN ('split_per_patient', 'covers_one_patient', 'confirmed_against_image')),
  resolved_by uuid,
  resolved_at timestamp with time zone,
  state text NOT NULL CONSTRAINT text_flag_state CHECK (state IN ('open', 'resolved')),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT text_flag_resolved CHECK (
    CASE state WHEN 'resolved'
      THEN decision IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL
      ELSE decision IS NULL AND resolved_by IS NULL AND resolved_at IS NULL END),
  CONSTRAINT text_flag_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT text_flag_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id),
  CONSTRAINT text_flag_page
    FOREIGN KEY (firm_id, page_id) REFERENCES files.page (firm_id, id),
  CONSTRAINT text_flag_version
    FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version (firm_id, id),
  CONSTRAINT text_flag_resolved_by
    FOREIGN KEY (firm_id, resolved_by) REFERENCES identity.account (firm_id, id)
);
CREATE INDEX text_flag_open_of_part ON files.text_flag (firm_id, part_id) WHERE state = 'open';
CREATE INDEX text_flag_of_page ON files.text_flag (firm_id, page_id);
ALTER TABLE files.text_flag ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.text_flag FOR SELECT TO rcm_owner_files USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_insert ON files.text_flag FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_files_update ON files.text_flag FOR UPDATE TO rcm_owner_files USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.text_flag TO rcm_owner_files;
GRANT INSERT ON files.text_flag TO rcm_owner_files;
GRANT UPDATE (decision, resolved_by, resolved_at, state, version) ON files.text_flag TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('text_flag', true);

-- The owner makes its functions in the next file, and the file after it takes the right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
