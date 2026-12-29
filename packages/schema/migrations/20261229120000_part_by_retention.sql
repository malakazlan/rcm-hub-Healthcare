-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For what is due for erasure: the documents of a firm by the day their time is counted from.
CREATE INDEX CONCURRENTLY part_by_retention ON files.part (firm_id, state, retention_start);
-- migrate:down
