-- owner: rcm_owner_tables
-- migrate:up
-- What a document is and what it concerns: one row for its kind, its patient and its insurer,
-- and one for each claim and each payment. Code proposes a row and a person decides it.
CREATE TABLE files.classification_and_link (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- Empty for a document of the firm.
  practice_id uuid,
  part_id uuid NOT NULL,
  subject text NOT NULL CONSTRAINT classification_and_link_subject CHECK (
    subject IN ('kind', 'claim', 'patient', 'insurer', 'payment')),
  document_kind text CONSTRAINT classification_and_link_document_kind CHECK (
    document_kind IN ('payment_file', 'claim_file', 'spreadsheet', 'clinical_note', 'denial_letter',
                      'insurer_decision', 'authorization_letter', 'signed_statement', 'patient_consent',
                      'insurer_reference_document', 'practice_agreement', 'records_request', 'refund_demand',
                      'platform_document', 'coverage_answer', 'insurer_contract', 'fee_schedule',
                      'schedule_confirmation', 'payment_statement', 'patient_payment', 'other')),
  claim_id uuid,
  patient_id uuid,
  insurer_id uuid,
  payment_id uuid,
  -- Code looked and proposed nothing.
  none_found boolean NOT NULL DEFAULT false,
  confidence numeric(4,3) CONSTRAINT classification_and_link_confidence CHECK (confidence BETWEEN 0 AND 1),
  decided_by uuid,
  decided_at timestamp with time zone,
  -- The request by which the document left a restricted kind (FR-P4-133).
  change_request_id uuid,
  state text NOT NULL CONSTRAINT classification_and_link_state CHECK (
    state IN ('proposed', 'confirmed', 'corrected')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT classification_and_link_version CHECK (version > 0),
  -- The one value is that of its subject, or nothing was found.
  CONSTRAINT classification_and_link_value CHECK (
    CASE WHEN none_found
         THEN pg_catalog.num_nonnulls(document_kind, claim_id, patient_id, insurer_id, payment_id) = 0
         ELSE pg_catalog.num_nonnulls(document_kind, claim_id, patient_id, insurer_id, payment_id) = 1
              AND CASE subject
                    WHEN 'kind' THEN document_kind IS NOT NULL
                    WHEN 'claim' THEN claim_id IS NOT NULL
                    WHEN 'patient' THEN patient_id IS NOT NULL
                    WHEN 'insurer' THEN insurer_id IS NOT NULL
                    ELSE payment_id IS NOT NULL END END),
  CONSTRAINT classification_and_link_decided CHECK (
    pg_catalog.num_nonnulls(decided_by, decided_at) = CASE state WHEN 'proposed' THEN 0 ELSE 2 END),
  CONSTRAINT classification_and_link_claim_once UNIQUE (firm_id, part_id, claim_id),
  CONSTRAINT classification_and_link_payment_once UNIQUE (firm_id, part_id, payment_id),
  CONSTRAINT classification_and_link_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT classification_and_link_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id),
  -- The practice is that of the document.
  CONSTRAINT classification_and_link_part_practice
    FOREIGN KEY (firm_id, part_id, practice_id) REFERENCES files.part (firm_id, id, practice_id),
  CONSTRAINT classification_and_link_account
    FOREIGN KEY (firm_id, decided_by) REFERENCES identity.account (firm_id, id)
);
CREATE UNIQUE INDEX classification_and_link_subject_once
  ON files.classification_and_link (firm_id, part_id, subject)
  WHERE subject IN ('kind', 'patient', 'insurer');
ALTER TABLE files.classification_and_link ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.classification_and_link FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.classification_and_link FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.classification_and_link FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.classification_and_link FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.classification_and_link TO rcm_owner_files;
GRANT INSERT ON files.classification_and_link TO rcm_owner_files;
GRANT UPDATE ON files.classification_and_link TO rcm_owner_files;
GRANT DELETE ON files.classification_and_link TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('classification', true);
-- migrate:down
