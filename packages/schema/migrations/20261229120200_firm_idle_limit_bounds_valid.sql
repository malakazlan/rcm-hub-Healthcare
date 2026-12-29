-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.firm VALIDATE CONSTRAINT firm_idle_limit_minutes;
-- migrate:down
