-- owner: rcm_owner_tables
-- migrate:up
-- What the function that opens the scope of a platform step asks of the queue (record 014
-- point 4): the step by its id, of which run it is and what it is for. As on the steps of the
-- firms it reads before a scope exists, so the policy shows every row, and the hash of the
-- token in the function is the wall (record 002 point 9). It changes nothing in the queue.
CREATE POLICY rcm_owner_scope_select ON queue.platform_step FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT (id, firm_id, platform_job_id, step_kind, subject_kind, subject_id, lease_hash, state) ON queue.platform_step TO rcm_owner_scope;
-- migrate:down
