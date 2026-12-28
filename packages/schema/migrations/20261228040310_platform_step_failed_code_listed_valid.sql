-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE queue.platform_step VALIDATE CONSTRAINT platform_step_failed_code_listed;
-- migrate:down
