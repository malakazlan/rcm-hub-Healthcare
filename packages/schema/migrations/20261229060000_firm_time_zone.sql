-- owner: rcm_owner_tables
-- migrate:up
-- The one home of a firm's time zone (NFR-RES-17). The firms that are here already get New
-- York from the default, which the next file takes away: whoever makes a firm states its zone.
ALTER TABLE identity.firm ADD COLUMN time_zone text DEFAULT 'America/New_York';
GRANT SELECT (time_zone) ON identity.firm TO rcm_owner_scope;
-- migrate:down
