-- owner: rcm_owner_tables
-- migrate:up
-- Whether a practice of a job is still worked in: its assignments stay when it is archived.
CREATE POLICY rcm_owner_scope_select ON identity.practice FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT (id, firm_id, state) ON identity.practice TO rcm_owner_scope;
-- migrate:down
