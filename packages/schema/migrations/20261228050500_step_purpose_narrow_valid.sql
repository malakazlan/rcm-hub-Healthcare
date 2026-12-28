-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE queue.step VALIDATE CONSTRAINT step_purpose;
-- migrate:down
