-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the take: the steps of a class that are handed out, which count against the cap.
CREATE INDEX CONCURRENTLY platform_step_leased ON queue.platform_step (class, lease_until) WHERE lease_until IS NOT NULL;
-- migrate:down
