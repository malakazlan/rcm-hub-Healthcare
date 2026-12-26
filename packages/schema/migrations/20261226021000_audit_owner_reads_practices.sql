-- owner: rcm_owner_tables
-- migrate:up
GRANT USAGE ON SCHEMA identity TO rcm_owner_audit;
-- The function asks whether a practice is one of the scope's firm.
CREATE POLICY rcm_owner_audit_select ON identity.practice FOR SELECT TO rcm_owner_audit USING (true);
GRANT SELECT (id, firm_id) ON identity.practice TO rcm_owner_audit;
-- migrate:down
