-- owner: rcm_owner_tables
-- migrate:up
-- A ticket by which one person takes one document away, once and within a minute (FR-P3-147). It
-- is kept as a hash alone, and only the functions of files read or write it (SR-P3-025).
CREATE TABLE files.ticket (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- Empty for a document of the firm.
  practice_id uuid,
  ticket_hash bytea NOT NULL CONSTRAINT ticket_ticket_hash CHECK (pg_catalog.octet_length(ticket_hash) = 32),
  account_id uuid NOT NULL,
  -- Empty until a scope names its session.
  session_id uuid,
  part_id uuid NOT NULL,
  -- The hash of the bytes of the document under a key of the firm.
  file_hash bytea NOT NULL CONSTRAINT ticket_file_hash CHECK (pg_catalog.octet_length(file_hash) = 33),
  purpose text NOT NULL CONSTRAINT ticket_purpose CHECK (purpose IN ('single_document')),
  issued_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  state text NOT NULL CONSTRAINT ticket_state CHECK (state IN ('issued', 'used', 'expired')),
  used_at timestamp with time zone,
  CONSTRAINT ticket_time CHECK (
    expires_at - issued_at BETWEEN '30 seconds'::interval AND '120 seconds'::interval),
  CONSTRAINT ticket_used CHECK ((state = 'used') = (used_at IS NOT NULL)),
  CONSTRAINT ticket_hash_once UNIQUE (firm_id, ticket_hash),
  CONSTRAINT ticket_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT ticket_account
    FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id),
  CONSTRAINT ticket_part
    FOREIGN KEY (firm_id, part_id) REFERENCES files.part (firm_id, id),
  -- The practice is that of the document.
  CONSTRAINT ticket_part_practice
    FOREIGN KEY (firm_id, part_id, practice_id) REFERENCES files.part (firm_id, id, practice_id)
);
CREATE INDEX ticket_of_account ON files.ticket (firm_id, account_id, issued_at);
ALTER TABLE files.ticket ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.ticket FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.ticket FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.ticket FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.ticket FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.ticket TO rcm_owner_files;
GRANT INSERT ON files.ticket TO rcm_owner_files;
GRANT UPDATE ON files.ticket TO rcm_owner_files;
GRANT DELETE ON files.ticket TO rcm_owner_files;

-- What an event of the trail may tell of. A ticket for a document of the firm has no practice.
INSERT INTO audit.record_type (code, of_practice) VALUES ('ticket', false);
-- migrate:down
