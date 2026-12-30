-- owner: rcm_owner_session
-- migrate:up
-- An activity is written by another transaction than an end, and its clock can be ahead of the
-- start of that one. A session never ends before it was last used (LD 216): the two ends of
-- before are as they were but for this, and the third is the one at a limit.
CREATE OR REPLACE FUNCTION platform.session_end(which uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  held record;
  passed text;
BEGIN
  PERFORM platform.session_scope_checked();
  IF session_end.which IS NULL THEN
    RAISE EXCEPTION 'the session to end is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  SELECT s.state, s.started_at, s.last_activity_at, f.idle_limit_minutes INTO held
    FROM identity.session AS s
    JOIN identity.firm AS f ON f.id = s.firm_id
   WHERE s.id = session_end.which AND s.firm_id = (SELECT platform.scope_firm())
     AND s.account_id = (SELECT platform.scope_account())
     FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF held.state = 'ended' THEN
    RETURN 'already';
  END IF;
  passed := platform.session_limit(held.started_at, held.last_activity_at, held.idle_limit_minutes,
    clock_timestamp());
  UPDATE identity.session AS s
     SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
         end_cause = CASE WHEN passed IS NOT NULL THEN passed
                          WHEN s.id = (SELECT platform.scope_session()) THEN 'signed_out'
                          ELSE 'ended_by_self' END
   WHERE s.id = session_end.which;
  RETURN CASE WHEN passed IS NULL THEN 'ended' ELSE 'already' END;
END
$$;

CREATE OR REPLACE FUNCTION platform.sessions_end_of(account uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ended integer;
BEGIN
  PERFORM platform.session_scope_checked();
  IF sessions_end_of.account IS NULL THEN
    RAISE EXCEPTION 'the user whose sessions end is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  WITH held AS (
    SELECT s.id FROM identity.session AS s
     WHERE s.firm_id = (SELECT platform.scope_firm()) AND s.account_id = sessions_end_of.account
       AND s.state = 'active'
     ORDER BY s.id
       FOR NO KEY UPDATE
  ), done AS (
    UPDATE identity.session AS s
       SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
           end_cause = 'ended_by_administrator'
      FROM held WHERE s.id = held.id
    RETURNING s.id
  )
  SELECT (SELECT count(*) FROM done) INTO ended
    FROM identity.account AS a
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.id = sessions_end_of.account;
  RETURN ended;
END
$$;

-- The end of a session that is past a limit, and which limit it was; null where there is nothing
-- to end. For the function that finds a session by its token (record 004), which looked before the
-- lock: in between the session can have ended or been used, so it is looked at again here.
CREATE FUNCTION platform.session_end_at_limit(session uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  passed text;
BEGIN
  SELECT platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, clock_timestamp())
    INTO passed
    FROM identity.session AS s
    JOIN identity.firm AS f ON f.id = s.firm_id
   WHERE s.id = session_end_at_limit.session AND s.firm_id = (SELECT platform.scope_firm())
     AND s.state = 'active'
     FOR NO KEY UPDATE OF s;
  IF passed IS NOT NULL THEN
    UPDATE identity.session AS s
       SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
           end_cause = passed
     WHERE s.id = session_end_at_limit.session;
  END IF;
  RETURN passed;
END
$$;
GRANT EXECUTE ON FUNCTION platform.session_end_at_limit(uuid) TO rcm_owner_scope;
-- migrate:down
