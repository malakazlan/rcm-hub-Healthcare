-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the part, which refers to its file together with the firm of both.
CREATE UNIQUE INDEX CONCURRENTLY received_file_of_firm ON files.received_file (firm_id, id);
-- migrate:down
