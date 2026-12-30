-- owner: rcm_owner_tables
-- migrate:up
-- Who gave a user a role (FR-P2-085), and the release of the version of the role that said that
-- one person may (FR-P2-131). Empty in the rows of before: nothing on a server has written one.
ALTER TABLE identity.role_grant
  ADD COLUMN given_by uuid,
  ADD COLUMN catalogue_release text;
-- migrate:down
