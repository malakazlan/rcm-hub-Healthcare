-- owner: rcm_owner_tables
-- migrate:up
-- Who holds a role is written by the functions of one owner alone (record 003), and in the firm of
-- the scope.
CREATE POLICY rcm_owner_access_select ON identity.role_grant FOR SELECT TO rcm_owner_access USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, account_id, role_code, state, version) ON identity.role_grant TO rcm_owner_access;
-- migrate:down
