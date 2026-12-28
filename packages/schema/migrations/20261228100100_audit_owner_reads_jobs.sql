-- owner: rcm_owner_tables
-- migrate:up
-- The function of audit events asks whether a job is one of the scope's firm and of its
-- person. It reads three columns, and nothing of what the job is for or how it stands.
CREATE POLICY rcm_owner_audit_select ON identity.job FOR SELECT TO rcm_owner_audit USING (true);
GRANT SELECT (id, firm_id, started_by) ON identity.job TO rcm_owner_audit;
-- migrate:down
