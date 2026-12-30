-- owner: rcm_owner_tables
-- migrate:up
-- Whether an account is a user of the firm of the scope, and not deactivated.
CREATE POLICY rcm_owner_access_select ON identity.account FOR SELECT TO rcm_owner_access USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, kind, state) ON identity.account TO rcm_owner_access;
-- migrate:down
