-- owner: rcm_owner_scope
-- migrate:up
-- What a job's transaction asks of its scope, and the opener of its step. The opener of the
-- staff and that of a platform step stay closed to them.
GRANT EXECUTE ON FUNCTION
  platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin(),
  platform.scope_all(), platform.scope_practices(), platform.scope_has(text), platform.scope_purpose(),
  platform.scope_is_of_staff(), platform.scope_begin_step(uuid, bytea)
  TO rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
