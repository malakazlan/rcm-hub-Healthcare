-- owner: rcm_owner_tables
-- migrate:up
-- A further value is not a place for bulk: a number of any length is still one value.
ALTER TABLE audit.event
  ADD CONSTRAINT event_detail_size CHECK (pg_catalog.octet_length(detail::text) <= 16384) NOT VALID;
-- migrate:down
