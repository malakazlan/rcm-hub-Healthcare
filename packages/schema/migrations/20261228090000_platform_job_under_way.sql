-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the settling of platform jobs: those that have not ended, in the order in which it reads them.
CREATE INDEX CONCURRENTLY platform_job_under_way ON identity.platform_job (state, id) WHERE state IN ('queued', 'running');
-- migrate:down
