-- owner: rcm_owner_audit
-- migrate:up
-- A step that changes something writes its event in its own transaction (LD 200).
GRANT EXECUTE ON FUNCTION platform.audit_append(
  text, text, uuid, text, uuid, uuid, integer, jsonb, integer, integer, bytea, uuid, text,
  integer, jsonb, uuid, uuid, inet, text
) TO rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
