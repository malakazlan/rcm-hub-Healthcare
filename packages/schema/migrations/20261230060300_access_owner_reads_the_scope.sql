-- owner: rcm_owner_scope
-- migrate:up
-- The functions of access take the firm and who gives from the scope, and neither from their
-- caller, and ask that a person of the staff opened it whose permission reaches the firm.
GRANT EXECUTE ON FUNCTION platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin(), platform.scope_reaches(text, uuid) TO rcm_owner_access;
-- migrate:down
