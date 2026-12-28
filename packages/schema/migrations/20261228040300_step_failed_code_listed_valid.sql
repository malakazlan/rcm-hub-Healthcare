-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE queue.step VALIDATE CONSTRAINT step_failed_code_listed;
-- migrate:down
