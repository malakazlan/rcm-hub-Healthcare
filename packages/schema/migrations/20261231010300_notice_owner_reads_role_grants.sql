-- owner: rcm_owner_tables
-- migrate:up
-- Who holds a role in the firm of the scope, for the notices that are for a role.
CREATE POLICY rcm_owner_notice_select ON identity.role_grant FOR SELECT TO rcm_owner_notice USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (firm_id, account_id, role_code, state) ON identity.role_grant TO rcm_owner_notice;
-- migrate:down
