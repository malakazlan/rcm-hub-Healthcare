-- owner: rcm_owner_tables
-- migrate:up
-- The login that runs the check of a file calls functions of this schema, and holds no right
-- on any table in it.
GRANT USAGE ON SCHEMA files TO rcm_job_normal;

-- A document of a practice, taken from a received file: one file has one or more. What the
-- file says of its arrival is copied, so that it is still known when that file is erased.
CREATE TABLE files.part (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- The name by which a user of the client is told of it.
  token uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
  practice_id uuid,
  practice_count integer NOT NULL DEFAULT 0 CONSTRAINT part_practice_count CHECK (practice_count >= 0),
  practices_resolved boolean NOT NULL DEFAULT true,
  receipt_id uuid NOT NULL,
  -- Empty when that file has been erased.
  received_file_id uuid,
  -- Its place among the parts of its file, from 1.
  number integer NOT NULL CONSTRAINT part_number CHECK (number >= 1),
  -- The part that a person split into this one and others.
  split_from_id uuid,
  origin text NOT NULL CONSTRAINT part_origin CHECK (
    origin IN ('upload', 'clearinghouse', 'client_user', 'platform')),
  origin_account_id uuid,
  origin_connection_id uuid,
  received_at timestamp with time zone NOT NULL,
  -- The hash of the file under a key of the firm, which outlives the file, and the SHA-256 of
  -- the bytes of the part.
  received_file_hash bytea NOT NULL CONSTRAINT part_received_file_hash CHECK (
    pg_catalog.octet_length(received_file_hash) = 33),
  content_hash bytea NOT NULL CONSTRAINT part_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 32),
  -- Where in the file it was: {"method": "stored" or "deflate", "ranges": [[start, end], ...]},
  -- or the numbers of its pages.
  byte_ranges jsonb CONSTRAINT part_byte_ranges CHECK (
    byte_ranges IS NULL
    OR (CASE WHEN pg_catalog.jsonb_typeof(byte_ranges) = 'object' THEN
          byte_ranges - '{method,ranges}'::text[] = '{}'
          AND byte_ranges ->> 'method' IN ('stored', 'deflate')
          AND CASE WHEN pg_catalog.jsonb_typeof(byte_ranges -> 'ranges') = 'array'
                   THEN pg_catalog.jsonb_array_length(byte_ranges -> 'ranges') > 0 END
        END) IS TRUE),
  page_range jsonb CONSTRAINT part_page_range CHECK (
    page_range IS NULL
    OR (CASE WHEN pg_catalog.jsonb_typeof(page_range) = 'array'
             THEN pg_catalog.jsonb_array_length(page_range) > 0 END) IS TRUE),
  -- One of the parts of one payment that several practices share, with the number of it.
  is_share_of_transfer boolean NOT NULL DEFAULT false,
  transfer_trace_number text,
  page_count integer CONSTRAINT part_page_count CHECK (page_count BETWEEN 1 AND 2000),
  -- For display to users of the firm: it can name a patient.
  file_name text CONSTRAINT part_file_name CHECK (pg_catalog.length(file_name) BETWEEN 1 AND 255),
  document_kind text CONSTRAINT part_document_kind CHECK (
    document_kind IN ('payment_file', 'claim_file', 'spreadsheet', 'clinical_note', 'denial_letter',
                      'insurer_decision', 'authorization_letter', 'signed_statement', 'patient_consent',
                      'insurer_reference_document', 'practice_agreement', 'records_request', 'refund_demand',
                      'platform_document', 'coverage_answer', 'insurer_contract', 'fee_schedule',
                      'schedule_confirmation', 'payment_statement', 'patient_payment', 'other')),
  restricted_kind text CONSTRAINT part_restricted_kind CHECK (
    restricted_kind IN ('coverage_answer', 'insurer_contract', 'fee_schedule', 'schedule_confirmation')),
  is_protected boolean NOT NULL DEFAULT false,
  file_state_ok boolean NOT NULL DEFAULT true,
  -- The day from which the time it is kept is counted.
  retention_start date,
  failed_attempts integer NOT NULL DEFAULT 0 CONSTRAINT part_failed_attempts CHECK (failed_attempts >= 0),
  reason text CONSTRAINT part_reason CHECK (
    reason IN ('not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan', 'scan_partial',
               'scanner_down', 'signatures_old', 'over_plan_limit', 'reader_down', 'worker_failed',
               'card_data', 'failed_later_scan', 'confidence_low')),
  object uuid,
  state text NOT NULL CONSTRAINT part_state CHECK (
    state IN ('held', 'waiting', 'reading', 'ready', 'needs_attention', 'failed', 'removed', 'quarantined',
              'replaced_by_split', 'being_erased')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT part_version CHECK (version > 0),
  CONSTRAINT part_place CHECK (pg_catalog.num_nonnulls(byte_ranges, page_range) = 1),
  CONSTRAINT part_transfer_trace_number CHECK (is_share_of_transfer = (transfer_trace_number IS NOT NULL)),
  -- One of no practice says why: it is held, it is of every practice, or it is of several.
  CONSTRAINT part_practice CHECK (
    practice_id IS NOT NULL OR state = 'held'
    OR (document_kind = 'insurer_reference_document') IS TRUE OR practice_count > 0),
  CONSTRAINT part_of_firm UNIQUE (firm_id, id),
  CONSTRAINT part_token_once UNIQUE (firm_id, token),
  CONSTRAINT part_object_once UNIQUE (firm_id, object),
  CONSTRAINT part_practice_of_firm
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT part_receipt
    FOREIGN KEY (firm_id, receipt_id) REFERENCES files.received_file_live_key (firm_id, id),
  CONSTRAINT part_received_file
    FOREIGN KEY (firm_id, received_file_id) REFERENCES files.received_file (firm_id, id),
  CONSTRAINT part_split_from
    FOREIGN KEY (firm_id, split_from_id) REFERENCES files.part (firm_id, id),
  CONSTRAINT part_account
    FOREIGN KEY (firm_id, origin_account_id) REFERENCES identity.account (firm_id, id),
  CONSTRAINT part_stored_object
    FOREIGN KEY (firm_id, object) REFERENCES files.stored_object (firm_id, id)
);
CREATE UNIQUE INDEX part_number_once ON files.part (firm_id, received_file_id, number)
  WHERE received_file_id IS NOT NULL;
CREATE INDEX part_of_receipt ON files.part (firm_id, receipt_id);
ALTER TABLE files.part ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON files.part FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and (select platform.scope_is_of_staff()));
CREATE POLICY rcm_owner_files_select ON files.part FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.part FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.part TO rcm_application;
GRANT SELECT ON files.part TO rcm_owner_files;
GRANT INSERT ON files.part TO rcm_owner_files;

-- What is left of a file that was refused: nothing of it but its hash under a key of the firm.
CREATE TABLE files.refused_file_record (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  content_hash bytea NOT NULL CONSTRAINT refused_file_record_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 33),
  size bigint NOT NULL CONSTRAINT refused_file_record_size CHECK (size BETWEEN 1 AND 209715200),
  reason text NOT NULL CONSTRAINT refused_file_record_reason CHECK (
    reason IN ('not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan', 'scan_partial',
               'scanner_down', 'signatures_old', 'over_plan_limit', 'reader_down', 'worker_failed',
               'card_data', 'failed_later_scan', 'confidence_low')),
  refused_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- The person, when a person sent it.
  account_id uuid,
  CONSTRAINT refused_file_record_account
    FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id)
);
ALTER TABLE files.refused_file_record ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.refused_file_record FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.refused_file_record FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON files.refused_file_record TO rcm_owner_files;
GRANT INSERT ON files.refused_file_record TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('part', true);
-- migrate:down
