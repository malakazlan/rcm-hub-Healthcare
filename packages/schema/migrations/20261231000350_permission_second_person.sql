-- owner: rcm_owner_tables
-- migrate:up
-- Whether a role that holds the permission is given by two people alone (FR-P2-128): said by the
-- release, for each version of a permission.
ALTER TABLE identity.permission ADD COLUMN second_person boolean NOT NULL DEFAULT false;
-- migrate:down
