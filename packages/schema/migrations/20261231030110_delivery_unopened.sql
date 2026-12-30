-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the counter, which is asked every few seconds from every screen: those not opened alone.
CREATE INDEX CONCURRENTLY delivery_unopened ON notice.delivery (firm_id, account_id, queued_at) WHERE channel = 'in_app' AND state = 'listed';
-- migrate:down
