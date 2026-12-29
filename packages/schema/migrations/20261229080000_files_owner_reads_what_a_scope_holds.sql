-- owner: rcm_owner_scope
-- migrate:up
-- The gate of the documents asks for the practices and the permissions of the scope (SR-P4-029).
GRANT EXECUTE ON FUNCTION platform.scope_all(), platform.scope_practices(), platform.scope_has(text) TO rcm_owner_files;
-- migrate:down
