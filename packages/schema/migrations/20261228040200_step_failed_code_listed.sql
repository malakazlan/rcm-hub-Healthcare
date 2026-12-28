-- owner: rcm_owner_tables
-- migrate:up
-- Why a step of a firm's job is failed: one of these four words, and no other.
ALTER TABLE queue.step
  ADD CONSTRAINT step_failed_code_listed CHECK (
    failed_code IN ('crashes_used_up', 'failures_used_up', 'job_ended', 'cancelled')) NOT VALID;
-- migrate:down
