-- owner: rcm_owner_tables
-- migrate:up
-- The functions of a document's owner change it, as those of a received file do.
CREATE POLICY rcm_owner_files_update ON files.part FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
GRANT UPDATE ON files.part TO rcm_owner_files;
-- migrate:down
