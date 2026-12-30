-- owner: rcm_owner_access
-- migrate:up
-- Whom a firm invites (FR-P1-003, FR-P1-004, FR-P1-006, FR-P1-196). The firm and who invites come
-- from the scope. Each of the first three asks itself whether that person may, and answers the
-- invitation, or nothing where the firm has none of that name that is open. One is open while its
-- state says so and its time has not come: it is asked of the clock, also after a wait. None says
-- whether an address is in use in another firm or by an account (FR-P1-100). The event of the act
-- is written after them; that of an invitation whose time had passed is written here.

-- What the three ask before they lock or read anything.
CREATE FUNCTION platform.invitation_change_checked() RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('user.invite', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'people are invited by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- With one role of a firm that is in force, or with none. A role that two people give may be
-- named: the invitation carries its name and gives nothing.
CREATE FUNCTION platform.invitation_make(email_address text, role text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  expired uuid;
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_make.email_address IS NULL THEN
    RAISE EXCEPTION 'the address is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Two at once would each count without the other: the one waits here for the other (place 1 of
  -- record 055).
  PERFORM FROM identity.firm AS f WHERE f.id = (SELECT platform.scope_firm()) FOR NO KEY UPDATE;
  IF invitation_make.role IS NOT NULL AND NOT EXISTS (
    SELECT FROM identity.role AS r
      JOIN identity.role_key AS k ON k.code = r.code
     WHERE r.code = invitation_make.role AND r.state = 'in_force' AND k.side = 'firm'
  ) THEN
    RETURN NULL;
  END IF;
  -- The one of the address whose time has passed is no more in the way.
  UPDATE identity.invitation AS i
     SET state = 'expired', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.email_address = invitation_make.email_address
     AND i.state IN ('pending', 'sent_again') AND i.expires_at <= clock_timestamp()
  RETURNING i.id INTO expired;
  IF EXISTS (
    SELECT FROM identity.invitation AS i
     WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.email_address = invitation_make.email_address
       AND i.state IN ('pending', 'sent_again')
  ) THEN
    RAISE EXCEPTION 'invitation_open' USING ERRCODE = 'unique_violation', CONSTRAINT = 'invitation_open';
  END IF;
  -- A hundred in a day of the firm, whatever became of them (ST-P1-020).
  IF (
    SELECT count(*) FROM identity.invitation AS i
     WHERE i.firm_id = (SELECT platform.scope_firm())
       AND i.invited_at >= (SELECT platform.firm_midnight(platform.firm_today()))
       AND i.invited_at < (SELECT platform.firm_midnight(platform.firm_today() + 1))
  ) >= 100 THEN
    RAISE EXCEPTION 'limit' USING ERRCODE = 'check_violation', CONSTRAINT = 'limit';
  END IF;
  IF expired IS NOT NULL THEN
    PERFORM platform.audit_append('invitation.expired', 'done', record_type => 'invitation',
      record => expired, detail => jsonb_build_object('by', 'making'), session => platform.scope_session());
  END IF;
  INSERT INTO identity.invitation AS i
    (firm_id, email_address, account_kind, role_code, role_side, invited_by, expires_at, state)
  VALUES (platform.scope_firm(), invitation_make.email_address, 'firm_user', invitation_make.role,
          CASE WHEN invitation_make.role IS NOT NULL THEN 'firm' END, platform.scope_account(),
          transaction_timestamp() + interval '72 hours', 'pending')
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;

-- It lives anew, and the link and the code that were sent before end here.
CREATE FUNCTION platform.invitation_again(invitation uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_again.invitation IS NULL THEN
    RAISE EXCEPTION 'the invitation is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  UPDATE identity.invitation AS i
     SET state = 'sent_again', token_hash = NULL, code_hash = NULL, attempts = 0,
         expires_at = clock_timestamp() + interval '72 hours', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_again.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;

CREATE FUNCTION platform.invitation_revoke(invitation uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_revoke.invitation IS NULL THEN
    RAISE EXCEPTION 'the invitation is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  UPDATE identity.invitation AS i
     SET state = 'revoked', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_revoke.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;

-- An attempt to send one, in the scope of its firm: the hashes of the token and of the code that
-- the sender made for this attempt take the place of those of the attempt before, and the time at
-- which it ends stays. For the sender alone, which is not there yet: no role may execute it.
CREATE FUNCTION platform.invitation_sending(invitation uuid, token_hash bytea, code_hash text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  invited uuid;
BEGIN
  IF invitation_sending.invitation IS NULL OR invitation_sending.token_hash IS NULL
     OR invitation_sending.code_hash IS NULL THEN
    RAISE EXCEPTION 'the invitation and both hashes are named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- A token is made for one attempt: one that was seen before is of no chance.
  IF platform.invitation_token_known(invitation_sending.token_hash) THEN
    RAISE EXCEPTION 'invitation_token' USING ERRCODE = 'unique_violation', CONSTRAINT = 'invitation_token';
  END IF;
  UPDATE identity.invitation AS i
     SET token_hash = invitation_sending.token_hash, code_hash = invitation_sending.code_hash,
         attempts = 0, version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_sending.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;

GRANT EXECUTE ON FUNCTION platform.invitation_make(text, text), platform.invitation_again(uuid), platform.invitation_revoke(uuid) TO rcm_application;
-- migrate:down
