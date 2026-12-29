-- owner: rcm_owner_scope
-- migrate:up
-- The functions of the check of a file ask that a step of a job opened the scope (SR-P4-029).
GRANT EXECUTE ON FUNCTION platform.scope_kind() TO rcm_owner_files;
-- migrate:down
