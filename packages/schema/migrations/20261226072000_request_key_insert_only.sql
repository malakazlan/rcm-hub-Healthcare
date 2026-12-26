-- owner: rcm_owner_tables
-- migrate:up
-- The outcome of a key is a row of its own table now, so no row of this one is changed:
-- the right to, its policy and the two columns it was for go.
REVOKE UPDATE (outcome, made) ON platform.request_key FROM rcm_application;
DROP POLICY rcm_application_update ON platform.request_key;
ALTER TABLE platform.request_key
  DROP CONSTRAINT request_key_check,
  DROP COLUMN outcome,
  DROP COLUMN made;
-- migrate:down
