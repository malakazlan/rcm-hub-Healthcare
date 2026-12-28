-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.job VALIDATE CONSTRAINT job_purpose;
-- migrate:down
