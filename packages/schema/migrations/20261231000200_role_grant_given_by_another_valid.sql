-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.role_grant
  VALIDATE CONSTRAINT role_grant_given_by,
  VALIDATE CONSTRAINT role_grant_given_by_another,
  VALIDATE CONSTRAINT role_grant_catalogue_release;
-- migrate:down
