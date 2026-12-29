-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.firm
  ADD CONSTRAINT firm_idle_limit_minutes CHECK (idle_limit_minutes BETWEEN 5 AND 30) NOT VALID;
-- migrate:down
