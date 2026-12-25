-- owner: rcm_owner_tables
-- migrate:up
-- The scope readers live in this schema, and every policy calls them.
GRANT USAGE ON SCHEMA platform TO rcm_application, rcm_emergency;
-- migrate:down
