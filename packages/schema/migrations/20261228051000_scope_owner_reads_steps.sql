-- owner: rcm_owner_tables
-- migrate:up
-- What the function that opens the scope of a step asks of the queue (record 014 point 4):
-- the step by its id, whose it is and for what, and where its kind has the purpose from. It
-- reads before a scope exists, as the staff opener reads a session, so the policy shows
-- every row: the hash of the token in the function is the wall (record 002 point 9). It
-- changes nothing in the queue, and so holds no right to lock a row there either.
GRANT USAGE ON SCHEMA queue TO rcm_owner_scope;
CREATE POLICY rcm_owner_scope_select ON queue.step FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT (id, firm_id, job_id, step_kind, purpose, subject_kind, subject_id, lease_hash, state) ON queue.step TO rcm_owner_scope;
GRANT SELECT (code, purpose_from) ON queue.step_kind TO rcm_owner_scope;
-- migrate:down
