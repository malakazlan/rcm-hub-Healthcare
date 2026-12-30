-- owner: rcm_owner_audit
-- migrate:up
-- That an invitation expired is written with its event by the function that writes it, which makes
-- the next one of the address.
GRANT EXECUTE ON FUNCTION platform.audit_append(
  text, text, uuid, text, uuid, uuid, integer, jsonb, integer, integer, bytea, uuid, text,
  integer, jsonb, uuid, uuid, inet, text
) TO rcm_owner_access;
-- migrate:down
