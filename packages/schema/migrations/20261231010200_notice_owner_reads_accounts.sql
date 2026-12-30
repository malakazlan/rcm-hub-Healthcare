-- owner: rcm_owner_tables
-- migrate:up
-- Whether an account that a notice is for is of the firm of the scope, and not deactivated.
GRANT USAGE ON SCHEMA identity TO rcm_owner_notice;
CREATE POLICY rcm_owner_notice_select ON identity.account FOR SELECT TO rcm_owner_notice USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, kind, state) ON identity.account TO rcm_owner_notice;
-- migrate:down
