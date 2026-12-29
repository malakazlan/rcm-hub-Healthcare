-- owner: rcm_owner_tables
-- migrate:up
-- How many minutes without input end a session of the firm (FR-P1-021). As its time zone: a
-- column of the firm, read where it is needed. Every firm that is here has the 15 of before.
ALTER TABLE identity.firm ADD COLUMN idle_limit_minutes smallint NOT NULL DEFAULT 15;
GRANT SELECT (idle_limit_minutes) ON identity.firm TO rcm_owner_scope;
-- migrate:down
