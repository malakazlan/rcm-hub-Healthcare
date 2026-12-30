-- owner: rcm_owner_access
-- migrate:up
-- Who may see which practice (FR-P2-004, record 003): a user is assigned to a practice or to every
-- one, and either is taken away. The firm and who gives come from the scope. Each function asks
-- itself whether that person may, holds the row of the user first (place 1 of record 055), and
-- only then looks at what stands: calls for one user follow one another. A named practice and
-- every practice are rows of their own, and neither ends the other. Each answers the row and
-- whether it wrote it, and no row where the firm has nothing of that name. The event of the act
-- is written after them.

-- What each asks before it writes, and the row of the user held. False: no user of the firm by
-- that name, or one who was deactivated.
CREATE FUNCTION platform.assignee_held(account uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('practice.assign', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'practices are assigned by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF assignee_held.account IS NULL THEN
    RAISE EXCEPTION 'the user is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Nobody changes their own (FR-P2-085).
  IF (assignee_held.account <> platform.scope_account()) IS NOT TRUE THEN
    RAISE EXCEPTION 'own_rights' USING ERRCODE = 'check_violation', CONSTRAINT = 'own_rights';
  END IF;
  -- A state that was changed while this waited is the one that counts.
  PERFORM FROM identity.account AS a
    WHERE a.id = assignee_held.account AND a.firm_id = (SELECT platform.scope_firm())
      AND a.kind = 'firm_user' AND a.state <> 'deactivated'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;

CREATE FUNCTION platform.practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant boolean := platform.assignee_held(practice_assign.account);
BEGIN
  changed := false;
  IF practice_assign.practice IS NULL THEN
    RAISE EXCEPTION 'the practice is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF NOT held OR NOT EXISTS (
    SELECT FROM identity.practice AS p
     WHERE p.id = practice_assign.practice AND p.firm_id = (SELECT platform.scope_firm())
  ) THEN
    RETURN;
  END IF;
  INSERT INTO identity.practice_assignment AS a
    (firm_id, account_id, all_practices, practice_id, state, given_by, given_at)
  VALUES (platform.scope_firm(), practice_assign.account, false, practice_assign.practice, 'in_force',
          platform.scope_account(), clock_timestamp())
  ON CONFLICT (firm_id, account_id, practice_id) WHERE state = 'in_force' AND NOT all_practices DO NOTHING
  RETURNING a.id INTO assignment;
  changed := FOUND;
  IF NOT changed THEN
    SELECT a.id INTO assignment
      FROM identity.practice_assignment AS a
     WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practice_assign.account
       AND a.practice_id = practice_assign.practice AND a.state = 'in_force' AND NOT a.all_practices;
  END IF;
END
$$;

CREATE FUNCTION platform.practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  changed := false;
  IF NOT platform.assignee_held(practices_assign_all.account) THEN
    RETURN;
  END IF;
  INSERT INTO identity.practice_assignment AS a
    (firm_id, account_id, all_practices, state, given_by, given_at)
  VALUES (platform.scope_firm(), practices_assign_all.account, true, 'in_force',
          platform.scope_account(), clock_timestamp())
  ON CONFLICT (firm_id, account_id) WHERE state = 'in_force' AND all_practices DO NOTHING
  RETURNING a.id INTO assignment;
  changed := FOUND;
  IF NOT changed THEN
    SELECT a.id INTO assignment
      FROM identity.practice_assignment AS a
     WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practices_assign_all.account
       AND a.state = 'in_force' AND a.all_practices;
  END IF;
END
$$;

CREATE FUNCTION platform.practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held constant boolean := platform.assignee_held(practice_unassign.account);
BEGIN
  changed := false;
  IF practice_unassign.practice IS NULL THEN
    RAISE EXCEPTION 'the practice is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF NOT held THEN
    RETURN;
  END IF;
  UPDATE identity.practice_assignment AS a
     SET state = 'ended', ended_at = clock_timestamp(), version = a.version + 1
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practice_unassign.account
     AND a.practice_id = practice_unassign.practice AND a.state = 'in_force' AND NOT a.all_practices
  RETURNING a.id INTO assignment;
  changed := FOUND;
END
$$;

-- The choice of every practice alone: what is named still stands.
CREATE FUNCTION platform.practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  changed := false;
  IF NOT platform.assignee_held(practices_unassign_all.account) THEN
    RETURN;
  END IF;
  UPDATE identity.practice_assignment AS a
     SET state = 'ended', ended_at = clock_timestamp(), version = a.version + 1
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practices_unassign_all.account
     AND a.state = 'in_force' AND a.all_practices
  RETURNING a.id INTO assignment;
  changed := FOUND;
END
$$;

GRANT EXECUTE ON FUNCTION platform.practice_assign(uuid, uuid), platform.practices_assign_all(uuid), platform.practice_unassign(uuid, uuid), platform.practices_unassign_all(uuid) TO rcm_application;
-- migrate:down
