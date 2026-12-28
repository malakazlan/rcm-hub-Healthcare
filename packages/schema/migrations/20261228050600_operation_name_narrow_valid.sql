-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE platform.operation VALIDATE CONSTRAINT operation_name;
-- migrate:down
