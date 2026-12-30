-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the list of a reader, newest first, and for the counter on every screen. With the
-- identifier, so that two of one moment have an order too and a page ends between them.
CREATE INDEX CONCURRENTLY delivery_of_reader ON notice.delivery (firm_id, account_id, queued_at DESC, id DESC) WHERE channel = 'in_app';
-- migrate:down
