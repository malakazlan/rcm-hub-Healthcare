-- owner: rcm_owner_scope
-- migrate:up
-- The functions of received files take the firm and the person from the scope, and neither
-- from their caller (SR-P4-029).
GRANT EXECUTE ON FUNCTION platform.scope_firm(), platform.scope_account() TO rcm_owner_files;
-- migrate:down
