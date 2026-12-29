-- owner: rcm_owner_tables
-- migrate:up
-- And they remove it, when a document is erased.
CREATE POLICY rcm_owner_files_delete ON files.part FOR DELETE TO rcm_owner_files USING (true);
GRANT DELETE ON files.part TO rcm_owner_files;
-- migrate:down
