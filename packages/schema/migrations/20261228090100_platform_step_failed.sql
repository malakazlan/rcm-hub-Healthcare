-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the settling of platform jobs: whether a job has a step that failed.
CREATE INDEX CONCURRENTLY platform_step_failed ON queue.platform_step (platform_job_id) WHERE state = 'failed';
-- migrate:down
