-- owner: rcm_owner_tables
-- migrate:up
-- The owner of the files makes two functions in the next file, and the file after it takes the
-- right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
