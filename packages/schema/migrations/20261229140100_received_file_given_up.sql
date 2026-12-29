-- owner: rcm_owner_tables
-- migrate:up
-- When a person gave up a file whose check had failed. The file stays failed.
ALTER TABLE files.received_file ADD COLUMN given_up_at timestamp with time zone;
-- migrate:down
