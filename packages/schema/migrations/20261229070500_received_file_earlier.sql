-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- The files that name a receipt as the earlier one, which a refusal of that one looks for.
CREATE INDEX CONCURRENTLY received_file_earlier ON files.received_file (firm_id, earlier_receipt_id) WHERE earlier_receipt_id IS NOT NULL;
-- migrate:down
