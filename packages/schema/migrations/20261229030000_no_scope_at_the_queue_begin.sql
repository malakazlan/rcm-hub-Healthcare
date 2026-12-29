-- owner: rcm_owner_tables
-- migrate:up
-- The owner of the queue replaces four of its functions in this schema in the next file, and
-- the file after that takes the right away again.
GRANT CREATE ON SCHEMA queue TO rcm_owner_queue;
-- migrate:down
