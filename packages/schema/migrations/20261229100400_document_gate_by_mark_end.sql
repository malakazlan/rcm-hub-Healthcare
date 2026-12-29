-- owner: rcm_owner_tables
-- migrate:up
-- The function is replaced: nobody but the owner of the schema makes anything in it.
REVOKE CREATE ON SCHEMA files FROM rcm_owner_files;
-- migrate:down
