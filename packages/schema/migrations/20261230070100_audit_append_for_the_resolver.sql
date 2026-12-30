-- owner: rcm_owner_audit
-- migrate:up
-- The end of a session at its limit is written with its event by one function of this owner,
-- under the scope that it writes for it.
GRANT EXECUTE ON FUNCTION platform.audit_append(
  text, text, uuid, text, uuid, uuid, integer, jsonb, integer, integer, bytea, uuid, text,
  integer, jsonb, uuid, uuid, inet, text
) TO rcm_owner_scope;
-- migrate:down
