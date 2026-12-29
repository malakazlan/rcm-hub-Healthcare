-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.firm
  VALIDATE CONSTRAINT firm_time_zone,
  VALIDATE CONSTRAINT firm_time_zone_while_open;
-- migrate:down
