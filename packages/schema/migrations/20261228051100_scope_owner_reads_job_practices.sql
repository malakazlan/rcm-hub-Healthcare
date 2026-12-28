-- owner: rcm_owner_tables
-- migrate:up
-- Which practices a job names.
CREATE POLICY rcm_owner_scope_select ON identity.job_practice FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT (firm_id, job_id, practice_id) ON identity.job_practice TO rcm_owner_scope;
-- migrate:down
