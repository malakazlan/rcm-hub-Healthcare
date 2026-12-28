-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For the received file, which refers to its object together with the firm of both.
CREATE UNIQUE INDEX CONCURRENTLY stored_object_of_firm ON files.stored_object (firm_id, id);
-- migrate:down
