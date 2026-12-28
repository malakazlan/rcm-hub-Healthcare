-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the settling of jobs: those that have not ended, in the order in which it reads them.
CREATE INDEX CONCURRENTLY job_under_way ON identity.job (state, id) WHERE state IN ('queued', 'running');
-- migrate:down
