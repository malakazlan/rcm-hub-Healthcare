-- owner: rcm_owner_tables
-- migrate:up
-- The login of the taker and those of the jobs (record 003, LD 203) call functions and hold no
-- right on any table: what a job reads and writes comes with the operations that it runs. The
-- taker calls the queue alone; the scope's readers and the audit function are in `platform`.
GRANT USAGE ON SCHEMA queue TO rcm_queue, rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
GRANT USAGE ON SCHEMA platform TO rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- The opener of a step asks which login its kind is registered to.
GRANT SELECT (role) ON queue.step_kind TO rcm_owner_scope;
-- migrate:down
