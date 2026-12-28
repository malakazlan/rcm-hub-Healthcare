-- owner: rcm_owner_scope
-- migrate:up
-- The function of audit events writes the job of a scope of a job, and no event at all under
-- one of the platform: so it asks for the kind (record 014 point 4).
GRANT EXECUTE ON FUNCTION platform.scope_kind() TO rcm_owner_audit;
-- migrate:down
