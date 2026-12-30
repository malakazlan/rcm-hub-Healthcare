-- owner: rcm_owner_tables
-- migrate:up
-- One text of the requirements has 498 characters, so a permission may say 600. A permission
-- is counted by its versions and not by its releases: an older release that is run again puts
-- its own list back as new versions, under a name that the table has seen (LD 217). And a
-- version keeps the group it had when a later one is of another: the key is found by its name.
-- Both tables are empty on every server.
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
-- That reference was the one user of this key. It is of another table, so a statement of its
-- own, after the one that takes the reference away.
ALTER TABLE identity.permission_key
  DROP CONSTRAINT permission_key_name_permission_group_key;
-- migrate:down
