-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE platform.operation
  VALIDATE CONSTRAINT operation_proof,
  VALIDATE CONSTRAINT operation_second_person;
-- migrate:down
