-- owner: rcm_owner_tables
-- migrate:up
-- The functions of the check see whose an object is, and nothing by which it is found or opened.
CREATE POLICY rcm_owner_files_select ON files.stored_object FOR SELECT TO rcm_owner_files USING (true);
GRANT SELECT (id, firm_id, practice_id, owner_type, owner_id) ON files.stored_object TO rcm_owner_files;
-- migrate:down
