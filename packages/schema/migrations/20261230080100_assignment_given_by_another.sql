-- owner: rcm_owner_tables
-- migrate:up
-- Another user of the same firm, and never the one who holds it.
ALTER TABLE identity.practice_assignment
  ADD CONSTRAINT practice_assignment_given_by FOREIGN KEY (firm_id, given_by)
    REFERENCES identity.account (firm_id, id) NOT VALID,
  ADD CONSTRAINT practice_assignment_given_by_another
    CHECK (given_by IS DISTINCT FROM account_id) NOT VALID;
-- migrate:down
