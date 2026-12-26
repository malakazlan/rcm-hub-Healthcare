-- owner: rcm_owner_scope
-- migrate:up
-- The function that writes an audit event takes the firm and the actor from the scope,
-- and its insert policies compare the firm with it (record 005, LD 159).
GRANT EXECUTE ON FUNCTION
  platform.scope_firm(), platform.scope_account(), platform.scope_origin(),
  platform.scope_all(), platform.scope_practices()
  TO rcm_owner_audit;
-- migrate:down
