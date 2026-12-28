-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the settling of jobs: whether a job has a step that failed.
CREATE INDEX CONCURRENTLY step_failed ON queue.step (firm_id, job_id, failed_at) WHERE state = 'failed';
-- migrate:down
