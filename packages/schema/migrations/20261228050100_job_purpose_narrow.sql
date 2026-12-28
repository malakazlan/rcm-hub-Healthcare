-- owner: rcm_owner_tables
-- migrate:up
-- As before, and at most 63 characters: what the signed head of a scope holds. The check is
-- exchanged in one statement, so that no row is written between the two.
ALTER TABLE identity.job
  DROP CONSTRAINT job_purpose,
  ADD CONSTRAINT job_purpose CHECK (
    purpose ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'
    AND purpose !~ '__' AND pg_catalog.length(purpose) <= 63) NOT VALID;
-- migrate:down
