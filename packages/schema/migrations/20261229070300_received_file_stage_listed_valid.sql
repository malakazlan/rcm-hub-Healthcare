-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE files.received_file
  VALIDATE CONSTRAINT received_file_file_kind,
  VALIDATE CONSTRAINT received_file_failed_attempts,
  VALIDATE CONSTRAINT received_file_reason;
-- migrate:down
