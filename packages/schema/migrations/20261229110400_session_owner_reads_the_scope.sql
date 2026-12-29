-- owner: rcm_owner_scope
-- migrate:up
-- The functions of sessions take the firm and the person from the scope, and neither from
-- their caller, and ask that a person of the staff opened it.
GRANT EXECUTE ON FUNCTION platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin() TO rcm_owner_session;
-- migrate:down
