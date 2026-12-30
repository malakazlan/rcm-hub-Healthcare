-- owner: rcm_owner_access
-- migrate:up
-- Who holds which role of the firm (FR-P2-027, FR-P2-029, record 003). The firm and who gives come
-- from the scope. Each function asks itself whether that person may, and holds the row of the user
-- before it looks at what stands (place 1 of record 055): calls for one user follow one another.
-- The end of an administrator holds the row of the firm before that of the user. Each answers the
-- row and whether it wrote it, and no row where the firm has nothing of that name. The event of
-- the act is written after them.

-- What both ask before they lock or read anything.
CREATE FUNCTION platform.role_change_checked(account uuid, role text) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('user.role.assign', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'roles are given by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF role_change_checked.account IS NULL OR role_change_checked.role IS NULL THEN
    RAISE EXCEPTION 'the user and the role are named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Nobody changes their own (FR-P2-085).
  IF (role_change_checked.account <> platform.scope_account()) IS NOT TRUE THEN
    RAISE EXCEPTION 'own_rights' USING ERRCODE = 'check_violation', CONSTRAINT = 'own_rights';
  END IF;
END
$$;

-- The row of the user held. False: no user of the firm by that name, or one who was deactivated.
CREATE FUNCTION platform.role_holder_held(account uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- A state that was changed while this waited is the one that counts.
  PERFORM FROM identity.account AS a
    WHERE a.id = role_holder_held.account AND a.firm_id = (SELECT platform.scope_firm())
      AND a.kind = 'firm_user' AND a.state <> 'deactivated'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;

CREATE FUNCTION platform.role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  its_release text;
  is_of_two boolean;
BEGIN
  changed := false;
  PERFORM platform.role_change_checked(role_give.account, role_give.role);
  IF NOT platform.role_holder_held(role_give.account) THEN
    RETURN;
  END IF;
  -- The version in force and what it holds, in one look: what the grant rests on is what was asked.
  -- Two people give a role by its name, by a cell of it, or by a permission in force that it holds.
  SELECT r.release,
         r.code = 'firm_administrator'
           OR EXISTS (SELECT FROM identity.role_permission AS rp WHERE rp.role_id = r.id AND rp.second_person)
           OR EXISTS (SELECT FROM identity.role_permission AS rp
                        JOIN identity.permission AS p ON p.id = rp.permission_id
                       WHERE rp.role_id = r.id AND p.state = 'in_force' AND p.second_person)
    INTO its_release, is_of_two
    FROM identity.role AS r
    JOIN identity.role_key AS k ON k.code = r.code
   WHERE r.code = role_give.role AND r.state = 'in_force' AND k.side = 'firm';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- One person alone gives none of these (FR-P2-128).
  IF is_of_two THEN
    RAISE EXCEPTION 'second_person' USING ERRCODE = 'check_violation', CONSTRAINT = 'second_person';
  END IF;
  INSERT INTO identity.role_grant AS g
    (firm_id, account_id, account_kind, role_code, role_side, state, given_by, catalogue_release, given_at)
  VALUES (platform.scope_firm(), role_give.account, 'firm_user', role_give.role, 'firm', 'in_force',
          platform.scope_account(), its_release, clock_timestamp())
  ON CONFLICT (firm_id, account_id, role_code) WHERE state = 'in_force' DO NOTHING
  RETURNING g.id INTO role_grant;
  changed := FOUND;
  IF NOT changed THEN
    SELECT g.id INTO role_grant
      FROM identity.role_grant AS g
     WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.account_id = role_give.account
       AND g.role_code = role_give.role AND g.state = 'in_force';
  END IF;
END
$$;

-- Any role, also one that a release withdrew since: the grant alone is asked for.
CREATE FUNCTION platform.role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  is_administrator constant boolean := role_end.role = 'firm_administrator';
  firm_state text;
BEGIN
  changed := false;
  PERFORM platform.role_change_checked(role_end.account, role_end.role);
  -- Two at once would each count the other: the one waits here for the other.
  IF is_administrator THEN
    SELECT f.state INTO firm_state
      FROM identity.firm AS f
     WHERE f.id = (SELECT platform.scope_firm())
       FOR NO KEY UPDATE;
  END IF;
  IF NOT platform.role_holder_held(role_end.account) THEN
    RETURN;
  END IF;
  UPDATE identity.role_grant AS g
     SET state = 'ended', ended_at = clock_timestamp(), version = g.version + 1
   WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.account_id = role_end.account
     AND g.role_code = role_end.role AND g.state = 'in_force'
  RETURNING g.id INTO role_grant;
  changed := FOUND;
  -- A firm out of its set-up keeps two who are active (FR-P1-032).
  IF changed AND is_administrator AND firm_state IS DISTINCT FROM 'setup' AND (
    SELECT count(*)
      FROM identity.role_grant AS g
      JOIN identity.account AS a ON a.firm_id = g.firm_id AND a.id = g.account_id
     WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.role_code = role_end.role
       AND g.state = 'in_force' AND a.state = 'active'
  ) < 2 THEN
    RAISE EXCEPTION 'last_administrators'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'last_administrators';
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION platform.role_give(uuid, text), platform.role_end(uuid, text) TO rcm_application;
-- migrate:down
