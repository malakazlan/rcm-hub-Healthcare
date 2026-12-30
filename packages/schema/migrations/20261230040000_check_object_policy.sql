-- owner: rcm_owner_tables
-- migrate:up
-- The step that checks a file opens the object of the file and writes the rows of the objects
-- of its parts, each through a function of the owner of files. The policy holds what is
-- written to the firm of the scope, whatever a function says.
CREATE POLICY rcm_owner_files_insert ON files.stored_object FOR INSERT TO rcm_owner_files WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT (object_token, key_reference, content_hash, state) ON files.stored_object TO rcm_owner_files;
GRANT INSERT ON files.stored_object TO rcm_owner_files;
-- The owner makes its functions in the next file, and the file after it takes the right away.
GRANT CREATE ON SCHEMA files TO rcm_owner_files;
-- migrate:down
