-- owner: rcm_owner_scope
-- migrate:up
-- The sign-in with a passkey, in one transaction of the sign-in program: it begins, the program
-- verifies the answer, and a session is opened or the failure is told. No signature can be checked
-- here, so the login that runs these can open a session for whoever has a passkey; it cannot do it
-- without the event, and it is told nothing else (record 004).

-- The begin. The scope is of the passkey's firm and account, of a session that is not there yet
-- and of no right, and its purpose names the passkey. It does not prove that the challenge is
-- spent, because its caller can read it, go back to a savepoint and set it again: the mark on the
-- challenge does, which carries the session of the scope.
CREATE FUNCTION platform.sign_in_begin(credential text, challenge text, pre_session text) RETURNS TABLE (
  account_id uuid, public_key bytea, signature_count bigint, backup_eligible boolean
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
<<beginning>>
DECLARE
  kind constant text := 'passkey_sign_in';
  coming constant uuid := uuidv7();
  found_now record;
BEGIN
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a sign-in begins first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- What another sign-in wrote while this one waited has to be seen.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a sign-in begins in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- One that two firms hold is of nobody, as a token of two sessions.
  SELECT p.id, p.firm_id, p.account_id INTO beginning.found_now
    FROM identity.passkey AS p
   WHERE p.credential_identifier = sign_in_begin.credential
     AND (SELECT count(*) FROM identity.passkey AS twin
           WHERE twin.credential_identifier = p.credential_identifier) = 1;
  IF NOT FOUND THEN
    PERFORM platform.challenge_spend(beginning.kind, sign_in_begin.challenge, sign_in_begin.pre_session);
    RETURN;
  END IF;
  -- The scope first: the writer refuses a transaction in which something was written. An error
  -- that is caught here takes the scope away again.
  BEGIN
    PERFORM platform.scope_write(found_now.firm_id, found_now.account_id, 'staff', 'platform', false,
      '{}', '{}', '{}', coming, 'session.open.' || replace(found_now.id::text, '-', ''));
    IF platform.challenge_mark(beginning.kind, sign_in_begin.challenge, sign_in_begin.pre_session, coming)
       IS NOT TRUE THEN
      RAISE EXCEPTION 'the challenge is not there' USING ERRCODE = 'no_data_found';
    END IF;
  EXCEPTION WHEN no_data_found THEN
    RETURN;
  END;
  PERFORM platform.signer_hold(found_now.account_id);
  RETURN QUERY SELECT * FROM platform.passkey_hold(found_now.id);
END
$$;
GRANT EXECUTE ON FUNCTION platform.sign_in_begin(text, text, text) TO rcm_sign_in;

-- Ends what a begin of this transaction began, for the two that end one, and answers its passkey.
-- It takes the mark of that begin, so there is one end, and none for a begin that was taken back.
CREATE FUNCTION platform.sign_in_ended(credential text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  begun constant uuid :=
    substring(platform.scope_purpose() FROM '^session\.open\.([0-9a-f]{32})$')::uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM identity.passkey AS p
                  WHERE p.id = begun AND p.credential_identifier = sign_in_ended.credential)
     OR platform.challenge_end(platform.scope_session()) IS NOT TRUE THEN
    RAISE EXCEPTION 'no sign-in with this passkey is begun in this transaction'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN begun;
END
$$;

-- The event of a sign-in that failed.
CREATE FUNCTION platform.sign_in_refused(why text, source_address inet) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- The session of the scope never came to be; the writer of events asks for the scope's own.
  PERFORM platform.audit_append('session.sign_in_failed', 'failed', record_type => 'account',
    record => platform.scope_account(), reason_code => sign_in_refused.why,
    session => platform.scope_session(), source_address => sign_in_refused.source_address);
END
$$;

-- The end of a sign-in that the program has verified: a session, and its identifier; or none, and
-- null, where the account or its firm may not sign in or the counter did not rise. Either leaves
-- its event. A session of the same account that the browser still held ends with it.
CREATE FUNCTION platform.session_open(credential text, counter bigint, backup_state boolean, token text,
    old_token text, source_address inet, device_type text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  begun constant uuid := platform.sign_in_ended(session_open.credential);
  hash constant bytea := sha256(convert_to(session_open.token, 'UTF8'));
  opened constant uuid := platform.scope_session();
  written record;
  why text;
BEGIN
  IF (session_open.token ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'a session is opened with a token of 32 bytes in base64url'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF session_open.counter IS NULL OR session_open.backup_state IS NULL
     OR session_open.source_address IS NULL THEN
    RAISE EXCEPTION 'a session is opened with what its passkey said and where it was'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- In any firm: a token that two sessions have opens neither.
  IF EXISTS (SELECT FROM identity.session AS s WHERE s.identifier_hash = hash) THEN
    RAISE EXCEPTION 'a session has this token' USING ERRCODE = 'unique_violation';
  END IF;

  -- By the rules of the opener. The account is held since the begin.
  IF NOT EXISTS (SELECT FROM identity.account AS a JOIN identity.firm AS f ON f.id = a.firm_id
                  WHERE a.id = platform.scope_account() AND a.firm_id = platform.scope_firm()
                    AND a.kind = 'firm_user' AND a.state = 'active' AND f.state <> 'closed') THEN
    why := 'account_state';
  ELSE
    SELECT w.added, w.ended INTO written
      FROM platform.session_add(begun, session_open.counter, session_open.backup_state, hash,
             (SELECT s.id FROM identity.session AS s
               WHERE s.identifier_hash = sha256(convert_to(session_open.old_token, 'UTF8'))
                 AND s.firm_id = platform.scope_firm()),
             session_open.source_address, session_open.device_type) AS w;
    IF NOT written.added THEN
      why := 'counter';
    END IF;
  END IF;
  IF why IS NOT NULL THEN
    PERFORM platform.sign_in_refused(why, session_open.source_address);
    RETURN NULL;
  END IF;
  PERFORM platform.audit_append('session.signed_in', 'done', record_type => 'session', record => opened,
    session => opened, source_address => session_open.source_address,
    detail => CASE WHEN written.ended IS NOT NULL THEN jsonb_build_object('ended_session', written.ended) END);
  RETURN opened;
END
$$;

-- The end of one that was refused. The program commits it, and the challenge stays spent.
CREATE FUNCTION platform.sign_in_failed(credential text, why text, source_address inet) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM platform.sign_in_ended(sign_in_failed.credential);
  IF (sign_in_failed.why IN ('origin', 'relying_party', 'challenge', 'user_verification', 'signature',
        'counter', 'backup', 'form', 'algorithm', 'account_state')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a sign-in fails for a reason of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF sign_in_failed.source_address IS NULL THEN
    RAISE EXCEPTION 'a sign-in fails from somewhere' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  PERFORM platform.sign_in_refused(sign_in_failed.why, sign_in_failed.source_address);
END
$$;
GRANT EXECUTE ON FUNCTION platform.session_open(text, bigint, boolean, text, text, inet, text),
  platform.sign_in_failed(text, text, inet) TO rcm_sign_in;
-- migrate:down
