-- owner: rcm_owner_tables
-- migrate:up
-- The owner of the functions of received files makes them in this schema in the next file,
-- and the file after that takes the right away again.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
