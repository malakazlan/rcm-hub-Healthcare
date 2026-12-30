-- owner: rcm_owner_tables
-- migrate:up
-- Which practice a user may see is written by the functions of one owner alone (record 003), and
-- in the firm of the scope.
GRANT USAGE ON SCHEMA identity TO rcm_owner_access;
CREATE POLICY rcm_owner_access_select ON identity.practice_assignment FOR SELECT TO rcm_owner_access USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, account_id, all_practices, practice_id, state, version) ON identity.practice_assignment TO rcm_owner_access;
-- migrate:down
