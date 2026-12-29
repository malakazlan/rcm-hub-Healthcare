-- owner: rcm_owner_tables
-- migrate:up
-- What the check finds of a received file: its kind, how often the check failed, and why the
-- file is where it is.
ALTER TABLE files.received_file
  ADD COLUMN file_kind text,
  ADD COLUMN failed_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN reason text;
-- migrate:down
