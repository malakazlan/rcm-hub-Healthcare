-- owner: rcm_owner_tables
-- migrate:up
-- An object that its owner gave up is "discarded": its bytes and its key go after the commit that
-- says so, and nobody opens it from then on.
ALTER TABLE files.stored_object
  DROP CONSTRAINT stored_object_state,
  ADD CONSTRAINT stored_object_state CHECK (state IN ('stored', 'withheld', 'discarded')) NOT VALID;
-- migrate:down
