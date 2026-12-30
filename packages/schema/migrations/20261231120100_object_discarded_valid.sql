-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE files.stored_object VALIDATE CONSTRAINT stored_object_state;
-- migrate:down
