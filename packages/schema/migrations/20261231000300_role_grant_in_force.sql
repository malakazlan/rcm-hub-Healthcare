-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- A user holds a role once.
CREATE UNIQUE INDEX CONCURRENTLY role_grant_in_force ON identity.role_grant (firm_id, account_id, role_code)
  WHERE state = 'in_force';
-- migrate:down
