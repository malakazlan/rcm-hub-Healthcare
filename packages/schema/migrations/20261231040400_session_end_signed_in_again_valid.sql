-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.session VALIDATE CONSTRAINT session_end_cause;
-- migrate:down
