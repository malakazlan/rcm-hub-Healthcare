-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.job VALIDATE CONSTRAINT job_end_cause;
-- migrate:down
