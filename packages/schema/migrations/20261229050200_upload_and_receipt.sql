-- owner: rcm_owner_tables
-- migrate:up
-- The owner of the functions of received files. Its tables stay closed to every login.
GRANT USAGE ON SCHEMA files TO rcm_owner_files;

-- An upload in progress: whose it is, how long the file will be and how much of it is here.
-- The bytes are on the quarantine directory of the server until the upload is complete.
CREATE TABLE files.upload (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL DEFAULT platform.scope_firm() REFERENCES identity.firm (id),
  account_id uuid NOT NULL DEFAULT platform.scope_account(),
  practice_id uuid NOT NULL,
  -- 200 MB at most, as of every received file.
  declared_size bigint NOT NULL CONSTRAINT upload_declared_size CHECK (declared_size BETWEEN 1 AND 209715200),
  bytes_stored bigint NOT NULL DEFAULT 0,
  started_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- 24 hours after its start. By way of UTC, where a day has no change of the clock: a time
  -- plus a length depends on the zone of the session, and a generated column on nothing.
  expires_at timestamp with time zone NOT NULL GENERATED ALWAYS AS (
    ((started_at AT TIME ZONE 'UTC') + '24 hours'::interval) AT TIME ZONE 'UTC') STORED,
  -- The file that completing it made.
  received_file_id uuid,
  state text NOT NULL DEFAULT 'open' CONSTRAINT upload_state CHECK (
    state IN ('open', 'complete', 'expired', 'cancelled')),
  ended_at timestamp with time zone,
  CONSTRAINT upload_bytes_stored CHECK (bytes_stored BETWEEN 0 AND declared_size),
  CONSTRAINT upload_received_file CHECK ((state = 'complete') = (received_file_id IS NOT NULL)),
  CONSTRAINT upload_ended_at CHECK ((state = 'open') = (ended_at IS NULL)),
  CONSTRAINT upload_account
    FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id),
  CONSTRAINT upload_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id)
);
-- One upload made a file, or none.
CREATE UNIQUE INDEX upload_received_file_once ON files.upload (firm_id, received_file_id)
  WHERE received_file_id IS NOT NULL;
-- What a new upload has to leave room for.
CREATE INDEX upload_open ON files.upload (firm_id) WHERE state = 'open';
ALTER TABLE files.upload ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON files.upload FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff()));
CREATE POLICY rcm_application_insert ON files.upload FOR INSERT TO rcm_application WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff()));
CREATE POLICY rcm_application_update ON files.upload FOR UPDATE TO rcm_application USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff())) WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff()));
CREATE POLICY rcm_owner_files_select ON files.upload FOR SELECT TO rcm_owner_files USING (true);
GRANT SELECT ON files.upload TO rcm_application;
GRANT INSERT (firm_id, account_id, practice_id, declared_size) ON files.upload TO rcm_application;
GRANT UPDATE (bytes_stored, state, ended_at, received_file_id) ON files.upload TO rcm_application;
GRANT SELECT ON files.upload TO rcm_owner_files;

-- One row for each receipt, under the identifier that the file and its parts carry. The hash
-- is keyed with a key of the firm, so two firms with the same bytes hold two hashes
-- (SR-P4-047).
CREATE TABLE files.received_file_live_key (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  content_hash bytea NOT NULL CONSTRAINT received_file_live_key_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 33),
  -- False when nothing of the file is left: the same bytes can then be received again.
  is_live boolean NOT NULL DEFAULT true,
  CONSTRAINT received_file_live_key_of_firm UNIQUE (firm_id, id)
);
-- The same bytes are received once in a firm, also when two people send them at once.
CREATE UNIQUE INDEX received_file_live_key_live ON files.received_file_live_key (firm_id, content_hash)
  WHERE is_live;
CREATE INDEX received_file_live_key_ended ON files.received_file_live_key (firm_id, content_hash)
  WHERE NOT is_live;
ALTER TABLE files.received_file_live_key ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.received_file_live_key FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.received_file_live_key FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.received_file_live_key FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.received_file_live_key FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.received_file_live_key TO rcm_owner_files;
GRANT INSERT ON files.received_file_live_key TO rcm_owner_files;
GRANT UPDATE ON files.received_file_live_key TO rcm_owner_files;
GRANT DELETE ON files.received_file_live_key TO rcm_owner_files;

-- A file as it arrived, whole: what came, from whom and where its sealed bytes are.
-- Its caller states the key, which the row of its object names already.
CREATE TABLE files.received_file (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  receipt_id uuid NOT NULL,
  -- The upload that brought it, of a file that came so.
  upload_id uuid,
  -- The SHA-256 of the bytes as they arrived.
  content_hash bytea NOT NULL CONSTRAINT received_file_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 32),
  size bigint NOT NULL CONSTRAINT received_file_size CHECK (size BETWEEN 1 AND 209715200),
  -- As the user gave it, which can name a patient. No location is made of it (FR-P4-005).
  file_name text CONSTRAINT received_file_file_name CHECK (
    pg_catalog.length(file_name) BETWEEN 1 AND 255),
  origin text NOT NULL CONSTRAINT received_file_origin CHECK (
    origin IN ('upload', 'clearinghouse', 'client_user', 'platform')),
  origin_account_id uuid,
  received_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- The receipt of the same bytes before this one, which is no longer live.
  earlier_receipt_id uuid,
  erase_when_unheld boolean NOT NULL DEFAULT false,
  object uuid NOT NULL,
  state text NOT NULL CONSTRAINT received_file_state CHECK (
    state IN ('received', 'waiting', 'checking', 'failed', 'held_unread', 'to_be_sorted', 'sealed',
              'quarantined', 'being_erased')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT received_file_version CHECK (version > 0),
  CONSTRAINT received_file_origin_account CHECK (
    (origin IN ('upload', 'client_user')) = (origin_account_id IS NOT NULL)),
  CONSTRAINT received_file_receipt
    FOREIGN KEY (firm_id, receipt_id) REFERENCES files.received_file_live_key (firm_id, id),
  CONSTRAINT received_file_earlier_receipt
    FOREIGN KEY (firm_id, earlier_receipt_id) REFERENCES files.received_file_live_key (firm_id, id),
  CONSTRAINT received_file_account
    FOREIGN KEY (firm_id, origin_account_id) REFERENCES identity.account (firm_id, id),
  CONSTRAINT received_file_stored_object
    FOREIGN KEY (firm_id, object) REFERENCES files.stored_object (firm_id, id),
  CONSTRAINT received_file_receipt_once UNIQUE (firm_id, receipt_id),
  CONSTRAINT received_file_object_once UNIQUE (firm_id, object)
);
-- One upload makes one receipt, whatever is said of its bytes.
CREATE UNIQUE INDEX received_file_upload_once ON files.received_file (firm_id, upload_id)
  WHERE upload_id IS NOT NULL;
ALTER TABLE files.received_file ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.received_file FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.received_file FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.received_file FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.received_file FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.received_file TO rcm_owner_files;
GRANT INSERT ON files.received_file TO rcm_owner_files;
GRANT UPDATE ON files.received_file TO rcm_owner_files;
GRANT DELETE ON files.received_file TO rcm_owner_files;

-- What an event of the trail may tell of.
INSERT INTO audit.record_type (code, of_practice) VALUES ('upload', true), ('received_file', false);
-- migrate:down
