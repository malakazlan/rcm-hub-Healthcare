-- owner: rcm_owner_scope
-- migrate:up
-- The function that raises a notice takes the firm and who did it from the scope, and neither
-- from its caller, and asks that a person of the staff or a job opened it.
GRANT EXECUTE ON FUNCTION platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin() TO rcm_owner_notice;
-- migrate:down
