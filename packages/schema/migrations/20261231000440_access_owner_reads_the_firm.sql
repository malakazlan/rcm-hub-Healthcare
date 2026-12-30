-- owner: rcm_owner_tables
-- migrate:up
-- Whether the firm of the scope is still being set up.
CREATE POLICY rcm_owner_access_select ON identity.firm FOR SELECT TO rcm_owner_access USING (id = (select platform.scope_firm()));
GRANT SELECT (id, state) ON identity.firm TO rcm_owner_access;
-- migrate:down
