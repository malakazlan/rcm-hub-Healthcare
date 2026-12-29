-- owner: rcm_owner_tables
-- migrate:up transaction:false
-- For what is known of a document, which names it together with its practice.
CREATE UNIQUE INDEX CONCURRENTLY part_with_practice ON files.part (firm_id, id, practice_id);
-- migrate:down
