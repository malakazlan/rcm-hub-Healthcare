-- owner: rcm_owner_tables
-- migrate:up
-- As before, and at most 63 characters: what the signed head of a scope holds. The check is
-- exchanged in one statement, so that no row is written between the two.
ALTER TABLE platform.operation
  DROP CONSTRAINT operation_name,
  ADD CONSTRAINT operation_name CHECK (
    name ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'
    AND name !~ '__' AND pg_catalog.length(name) <= 63) NOT VALID;
-- migrate:down
