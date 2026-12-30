-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE files.part VALIDATE CONSTRAINT part_file_kind;
-- migrate:down
