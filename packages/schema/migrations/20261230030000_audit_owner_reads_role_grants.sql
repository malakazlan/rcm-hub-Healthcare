-- owner: rcm_owner_tables
-- migrate:up
-- The function of audit events names the roles of who acted, and reads them of the firm of the
-- scope alone. Before the function that reads them, so that no event is refused in between.
CREATE POLICY rcm_owner_audit_select ON identity.role_grant FOR SELECT TO rcm_owner_audit USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (firm_id, account_id, role_code, state) ON identity.role_grant TO rcm_owner_audit;
-- migrate:down
