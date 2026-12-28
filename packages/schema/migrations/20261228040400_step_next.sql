-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the take: who waits, for which kinds, and the next steps of one kind in their order.
CREATE INDEX CONCURRENTLY step_next ON queue.step (class, runtime, firm_id, step_kind, priority, due_at) WHERE state = 'ready';
-- migrate:down
