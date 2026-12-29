-- owner: rcm_owner_tables
-- migrate:up
-- One text of the requirements has 498 characters, so a permission may say 600. A permission
-- is counted by its versions and not by its releases: an older release that is run again puts
-- its own list back as new versions, under a name that the table has seen (LD 217). And a
-- version keeps the group it had when a later one is of another: the key is found by its name.
-- One statement, on a table that is empty on every server.
ALTER TABLE identity.permission
  DROP CONSTRAINT permission_allows_check,
  ADD CONSTRAINT permission_allows_check CHECK (pg_catalog.length(allows) <= 600),
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  DROP CONSTRAINT permission_name_release_key,
  ADD CONSTRAINT permission_name_version_key UNIQUE (name, version),
  DROP CONSTRAINT permission_name_permission_group_fkey,
  ADD CONSTRAINT permission_name_fkey FOREIGN KEY (name) REFERENCES identity.permission_key (name),
  ADD CONSTRAINT permission_permission_group_check CHECK (permission_group IN (
    'own', 'read', 'work', 'quality', 'approval', 'take_out', 'settings', 'administration',
    'compliance', 'client', 'operator'));
-- migrate:down
