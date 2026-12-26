-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE audit.event VALIDATE CONSTRAINT event_detail_size;
-- migrate:down
