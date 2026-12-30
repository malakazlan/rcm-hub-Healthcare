-- owner: rcm_owner_session
-- migrate:up
-- Holds a passkey of the firm of the scope until the transaction ends, and says what a sign-in
-- with it is held against.
CREATE FUNCTION platform.passkey_hold(passkey uuid) RETURNS TABLE (
  account_id uuid, public_key bytea, signature_count bigint, backup_eligible boolean
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY SELECT p.account_id, p.public_key, p.signature_count, p.backup_eligible
    FROM identity.passkey AS p
   WHERE p.id = passkey_hold.passkey AND p.firm_id = (SELECT platform.scope_firm())
     FOR NO KEY UPDATE;
END
$$;
GRANT EXECUTE ON FUNCTION platform.passkey_hold(uuid) TO rcm_owner_scope;

-- Writes a session that a passkey opened. Whose it is and its identifier are those of the scope
-- and stand in no argument. It answers whether the counter rose, or was and stays 0: where it did
-- not, nothing is written. `over` is the session that it takes the place of: which one that ended
-- is answered too. The passkey is held before a session, always in this order.
CREATE FUNCTION platform.session_add(passkey uuid, counter bigint, backup_state boolean,
    token_hash bytea, over uuid, source_address inet, device_type text) RETURNS TABLE (added boolean, ended uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  UPDATE identity.passkey AS p
     SET signature_count = session_add.counter, backup_state = session_add.backup_state,
         last_used_at = moment, version = p.version + 1
   WHERE p.id = session_add.passkey AND p.firm_id = (SELECT platform.scope_firm())
     AND p.account_id = (SELECT platform.scope_account())
     AND (session_add.counter > p.signature_count
          OR (session_add.counter = 0 AND p.signature_count = 0));
  added := FOUND;
  IF NOT added THEN
    RETURN NEXT;
    RETURN;
  END IF;
  INSERT INTO identity.session
         (id, firm_id, account_id, identifier_hash, started_at, last_activity_at,
          last_authenticated_at, state, sign_in_method, source_address, device_type)
  VALUES (platform.scope_session(), platform.scope_firm(), platform.scope_account(),
          session_add.token_hash, moment, moment, moment, 'active', 'passkey',
          session_add.source_address, session_add.device_type);
  UPDATE identity.session AS s
     SET state = 'ended', ended_at = greatest(moment, s.last_activity_at), end_cause = 'signed_in_again'
   WHERE s.id = session_add.over AND s.firm_id = (SELECT platform.scope_firm())
     AND s.account_id = (SELECT platform.scope_account()) AND s.state = 'active'
  RETURNING s.id INTO ended;
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION platform.session_add(uuid, bigint, boolean, bytea, uuid, inet, text) TO rcm_owner_scope;
-- migrate:down
