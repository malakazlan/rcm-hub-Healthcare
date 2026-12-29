-- owner: rcm_owner_tables
-- migrate:up
-- One row for each time that a document was taken out of use, or that a failed file was given
-- up: who did it, why, and what it was before. It outlives what it names.
CREATE TABLE files.removal (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- Of a received file that of its upload. Empty for a document of the firm.
  practice_id uuid,
  -- No foreign key: the row stays when the document or the file has been erased.
  part_id uuid,
  received_file_id uuid,
  reason_code text NOT NULL CONSTRAINT removal_reason_code CHECK (
    reason_code IN ('wrong_practice', 'wrong_patient', 'uploaded_by_mistake', 'failed_file_given_up')),
  -- What a restored document returns to.
  state_before text NOT NULL CONSTRAINT removal_state_before CHECK (
    state_before IN ('ready', 'needs_attention', 'failed')),
  removed_by uuid NOT NULL,
  removed_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  restored_by uuid,
  restored_at timestamp with time zone,
  state text NOT NULL CONSTRAINT removal_state CHECK (state IN ('hidden', 'restored')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT removal_version CHECK (version > 0),
  CONSTRAINT removal_of_one CHECK (pg_catalog.num_nonnulls(part_id, received_file_id) = 1),
  -- A file is given up and a document is removed: neither has a reason of the other.
  CONSTRAINT removal_reason_of_its_own CHECK (
    (reason_code = 'failed_file_given_up') = (received_file_id IS NOT NULL)),
  CONSTRAINT removal_restored CHECK (
    pg_catalog.num_nonnulls(restored_by, restored_at) = CASE state WHEN 'restored' THEN 2 ELSE 0 END),
  CONSTRAINT removal_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT removal_account
    FOREIGN KEY (firm_id, removed_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT removal_restored_account
    FOREIGN KEY (firm_id, restored_by) REFERENCES identity.account (firm_id, id)
);
-- A document is out of use once at a time.
CREATE UNIQUE INDEX removal_hidden_once ON files.removal (firm_id, part_id) WHERE state = 'hidden';
ALTER TABLE files.removal ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.removal FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.removal FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.removal FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.removal FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.removal TO rcm_owner_files;
GRANT INSERT ON files.removal TO rcm_owner_files;
GRANT UPDATE ON files.removal TO rcm_owner_files;
GRANT DELETE ON files.removal TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('removal', true);
-- migrate:down
