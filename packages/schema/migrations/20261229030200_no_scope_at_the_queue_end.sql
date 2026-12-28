-- owner: rcm_owner_tables
-- migrate:up
-- The functions are replaced: nobody but the owner of the schema makes anything in it.
REVOKE CREATE ON SCHEMA queue FROM rcm_owner_queue;
-- migrate:down
