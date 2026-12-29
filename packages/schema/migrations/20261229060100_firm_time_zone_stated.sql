-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.firm ALTER COLUMN time_zone DROP DEFAULT;
-- migrate:down
