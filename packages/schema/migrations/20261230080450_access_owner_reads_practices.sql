-- owner: rcm_owner_tables
-- migrate:up
-- Whether a practice is of the firm of the scope: that, and nothing else of it.
CREATE POLICY rcm_owner_access_select ON identity.practice FOR SELECT TO rcm_owner_access USING (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id) ON identity.practice TO rcm_owner_access;
-- migrate:down
