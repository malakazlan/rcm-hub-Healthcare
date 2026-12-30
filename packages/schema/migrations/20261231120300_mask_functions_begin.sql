-- owner: rcm_owner_tables
-- migrate:up
-- The functions of the masks discard the image that a page kept with less covered. The policy
-- holds the object to the firm of the scope, whatever a function says.
CREATE POLICY rcm_owner_files_update ON files.stored_object FOR UPDATE TO rcm_owner_files USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (state) ON files.stored_object TO rcm_owner_files;
-- The owner makes its functions in the next file, and the file after it takes the right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
