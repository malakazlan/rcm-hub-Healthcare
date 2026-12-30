-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.practice_assignment
  VALIDATE CONSTRAINT practice_assignment_given_by,
  VALIDATE CONSTRAINT practice_assignment_given_by_another;
-- migrate:down
