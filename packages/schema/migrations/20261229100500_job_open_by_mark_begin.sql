-- owner: rcm_owner_tables
-- migrate:up
-- The owner of the functions of the queue replaces one of them in the next file, and the file
-- after it takes the right away again.
GRANT CREATE ON SCHEMA queue TO rcm_owner_queue;
-- migrate:down
