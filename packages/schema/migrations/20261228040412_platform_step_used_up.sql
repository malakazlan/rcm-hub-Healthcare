-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the sweep: the steps that have used up their crashes and have not failed yet.
CREATE INDEX CONCURRENTLY platform_step_used_up ON queue.platform_step (lease_until) WHERE state = 'ready' AND crashes = max_crashes;
-- migrate:down
