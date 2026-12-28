-- owner: rcm_owner_tables
-- migrate:up
-- What an operation asks for besides a permission, in the words of the catalogue. Today it
-- knows one: the module that brings another word widens the check. Empty is a row that no
-- release has filled yet, and whoever reads it takes that for "not known", never for none.
ALTER TABLE platform.operation
  ADD COLUMN proof text,
  ADD COLUMN second_person text,
  ADD CONSTRAINT operation_proof CHECK (proof = 'none') NOT VALID,
  ADD CONSTRAINT operation_second_person CHECK (second_person = 'none') NOT VALID;
-- migrate:down
