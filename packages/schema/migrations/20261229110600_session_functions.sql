-- owner: rcm_owner_session
-- migrate:up
-- What a person does with sessions (record 004): lists their own, ends one of them, and ends
-- those of a user of their firm. The firm and the person come from the scope. Of the rows of
-- the lock order these lock those of identity.session alone (place 7 of record 055), by `id`;
-- the event of the act is written after them.

-- A list or an end is asked for by a person of the staff, and by nothing that runs for one.
CREATE FUNCTION platform.session_scope_checked() RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person') IS NOT TRUE THEN
    RAISE EXCEPTION 'sessions are listed and ended by a person of the staff'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- The limit that a session had passed at a moment, the one that came first, or null. The
-- opener, platform.scope_begin, keeps the same two.
CREATE FUNCTION platform.session_limit(
  started_at timestamp with time zone, last_activity_at timestamp with time zone,
  moment timestamp with time zone
) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN moment < least(last_activity_at + interval '15 minutes', started_at + interval '12 hours') THEN NULL
    WHEN last_activity_at + interval '15 minutes' <= started_at + interval '12 hours' THEN 'idle_limit'
    ELSE 'absolute_limit'
  END
$$;

CREATE FUNCTION platform.sessions_of_self() RETURNS TABLE (
  id uuid, started_at timestamp with time zone, last_activity_at timestamp with time zone,
  last_authenticated_at timestamp with time zone, sign_in_method text, device_type text,
  approximate_location text
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- The names of what is returned are names of columns too: a name without its owner is the column's.
#variable_conflict use_column
<<listing>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  PERFORM platform.session_scope_checked();
  RETURN QUERY
    SELECT s.id, s.started_at, s.last_activity_at, s.last_authenticated_at, s.sign_in_method,
           s.device_type, s.approximate_location
      FROM identity.session AS s
     WHERE s.firm_id = (SELECT platform.scope_firm()) AND s.account_id = (SELECT platform.scope_account())
       AND s.state = 'active'
       AND platform.session_limit(s.started_at, s.last_activity_at, listing.moment) IS NULL
       -- As the opener: a time that has not come yet, but for a clock that was set back.
       AND s.last_activity_at < listing.moment + interval '1 minute'
     ORDER BY s.last_activity_at DESC, s.id DESC
     LIMIT 50;
END
$$;

-- One session of the person. One of somebody else, one of another firm and none are one
-- answer, given by one statement. A session whose limits have passed has ended by them, and
-- is written so.
CREATE FUNCTION platform.session_end(which uuid, cause text) RETURNS text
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
  IF (session_end.cause IN ('signed_out', 'ended_by_self')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a person signs out or ends a session of their own'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT s.state, s.started_at, s.last_activity_at INTO held
    FROM identity.session AS s
   WHERE s.id = session_end.which AND s.firm_id = (SELECT platform.scope_firm())
     AND s.account_id = (SELECT platform.scope_account())
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF held.state = 'ended' THEN
    RETURN 'already';
  END IF;
  passed := platform.session_limit(held.started_at, held.last_activity_at, clock_timestamp());
  UPDATE identity.session AS s
     SET state = 'ended', ended_at = transaction_timestamp(),
         end_cause = coalesce(passed, session_end.cause)
   WHERE s.id = session_end.which;
  RETURN CASE WHEN passed IS NULL THEN 'ended' ELSE 'already' END;
END
$$;

-- Every active session of a user of the firm, and how many there were; null for an account
-- that is no user of it, one of another firm and none alike. One statement asks and ends.
-- Whether the caller may is asked before, by the check of the operation (user.session.end).
CREATE FUNCTION platform.sessions_end_of(account uuid) RETURNS integer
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
       SET state = 'ended', ended_at = transaction_timestamp(), end_cause = 'ended_by_administrator'
      FROM held WHERE s.id = held.id
    RETURNING s.id
  )
  SELECT (SELECT count(*) FROM done) INTO ended
    FROM identity.account AS a
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.id = sessions_end_of.account;
  RETURN ended;
END
$$;

GRANT EXECUTE ON FUNCTION platform.sessions_of_self(), platform.session_end(uuid, text), platform.sessions_end_of(uuid) TO rcm_application, rcm_emergency;
-- migrate:down
