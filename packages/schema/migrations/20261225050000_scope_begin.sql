-- owner: rcm_owner_scope
-- migrate:up
-- The staff opener (record 004 point 4). The request layer hands it the raw token of the
-- session and nothing else: who the caller is comes from the rows, at this moment. It
-- answers no row when it opens nothing, and says no reason. It writes no table.
CREATE FUNCTION platform.scope_begin(
  token text,
  OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text,
  OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[],
  OUT permissions text[], OUT marks text[], OUT abroad_firm boolean,
  OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone
) RETURNS SETOF record
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- The names of what is returned are names of columns too. A name without its owner is
-- the column's; the token and the clock are therefore always written with theirs, so
-- that a column of a later table cannot take their place.
#variable_conflict use_column
<<opener>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- The rows are read as they are now. A transaction of another level reads them as
  -- they were at its first statement: a user who was removed since would still open.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- IS NOT TRUE: a null token is no token.
  IF (scope_begin.token ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RETURN;
  END IF;

  -- One statement, so that every row is of one moment.
  SELECT s.id, a.id, f.id, f.state, f.restricted_administration,
         EXISTS (SELECT FROM identity.practice_assignment p
                  WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                    AND p.state = 'in_force' AND p.all_practices),
         coalesce((SELECT array_agg(p.practice_id ORDER BY p.practice_id)
                     FROM identity.practice_assignment p
                    WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                      AND p.state = 'in_force' AND NOT p.all_practices), '{}'),
         held.names, held.marks,
         EXISTS (SELECT FROM identity.location_setting l
                  WHERE l.firm_id = f.id AND l.level = 'firm' AND l.matter = 'viewing'
                    AND l.state = 'in_force' AND l.allowed),
         coalesce((SELECT array_agg(l.practice_id ORDER BY l.practice_id)
                     FROM identity.location_setting l
                    WHERE l.firm_id = f.id AND l.level = 'practice' AND l.matter = 'viewing'
                      AND l.state = 'in_force' AND l.allowed), '{}'),
         s.last_authenticated_at
    INTO session_id, account_id, firm_id, firm_state, restricted_administration,
         every_practice, practices, permissions, marks, abroad_firm, abroad_practices,
         last_authenticated_at
    FROM identity.session s
    JOIN identity.account a ON a.firm_id = s.firm_id AND a.id = s.account_id
    JOIN identity.firm f ON f.id = s.firm_id
   CROSS JOIN LATERAL (
     SELECT coalesce(array_agg(pair.name ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS names,
            coalesce(array_agg(pair.scope_mark ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS marks
       FROM (SELECT DISTINCT p.name, rp.scope_mark
               FROM identity.role_grant g
               JOIN identity.role r ON r.code = g.role_code AND r.state = 'in_force'
               JOIN identity.role_permission rp ON rp.role_id = r.id
               JOIN identity.permission p ON p.id = rp.permission_id AND p.state = 'in_force'
              -- A firm user holds roles of the firm's side only: the table refuses another.
              WHERE g.firm_id = a.firm_id AND g.account_id = a.id AND g.state = 'in_force') pair
   ) held
   WHERE s.identifier_hash = sha256(convert_to(scope_begin.token, 'UTF8'))
     AND s.state = 'active'
     AND opener.moment < s.last_activity_at + interval '15 minutes'
     AND opener.moment < s.started_at + interval '12 hours'
     -- A time that has not come yet would stretch both limits. The minute is for a clock
     -- that was set back.
     AND s.last_activity_at < opener.moment + interval '1 minute'
     -- One token is one session. The key of the table lets two firms hold one hash; a
     -- token that fits two rows, whatever their state, opens neither.
     AND (SELECT count(*) FROM identity.session twin
           WHERE twin.identifier_hash = s.identifier_hash) = 1
     AND a.kind = 'firm_user' AND a.state = 'active'
     AND f.state <> 'closed';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF every_practice THEN
    practices := '{}';
  END IF;

  -- The writer signs each permission once, whatever marks it came with.
  PERFORM platform.scope_write(firm_id, account_id, 'staff', 'person', every_practice,
    practices, permissions, '');
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION platform.scope_begin(text) TO rcm_application;
-- migrate:down
