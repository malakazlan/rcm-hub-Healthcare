-- owner: rcm_owner_scope
-- migrate:up
-- The functions that open a job and queue a step take the firm, the person, the practices
-- and the permissions from the scope, and nothing of these from their caller (record 014).
GRANT EXECUTE ON FUNCTION
  platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin(),
  platform.scope_all(), platform.scope_practices(), platform.scope_has(text)
  TO rcm_owner_queue;
-- migrate:down
