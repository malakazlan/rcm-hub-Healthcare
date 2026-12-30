-- owner: rcm_owner_tables
-- migrate:up
CREATE POLICY rcm_owner_access_insert ON identity.practice_assignment FOR INSERT TO rcm_owner_access WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON identity.practice_assignment TO rcm_owner_access;
-- migrate:down
