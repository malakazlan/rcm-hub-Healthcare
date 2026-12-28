-- owner: rcm_owner_tables
-- migrate:up
-- Why a step of a run of the platform is failed: one of these four words, and no other.
ALTER TABLE queue.platform_step
  ADD CONSTRAINT platform_step_failed_code_listed CHECK (
    failed_code IN ('crashes_used_up', 'failures_used_up', 'job_ended', 'cancelled')) NOT VALID;
-- migrate:down
