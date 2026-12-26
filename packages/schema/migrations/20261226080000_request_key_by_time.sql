-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the keys that a transaction claimed: the newest of an account, without its history.
CREATE INDEX CONCURRENTLY request_key_by_time ON platform.request_key (firm_id, account_id, created_at);
-- migrate:down
