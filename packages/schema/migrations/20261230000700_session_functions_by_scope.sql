-- owner: rcm_owner_session
-- migrate:up
-- The list and the end of a person's sessions take the session of the request from the scope,
-- and the idle limit from the firm (LD 214). Both change what they are given or give, so each is
-- made anew, and the function of the limits before them goes with the last that asked it.
DROP FUNCTION platform.sessions_of_self();
DROP FUNCTION platform.session_end(uuid, text);
DROP FUNCTION platform.session_limit(timestamp with time zone, timestamp with time zone, timestamp with time zone);

CREATE FUNCTION platform.sessions_of_self() RETURNS TABLE (
  id uuid, started_at timestamp with time zone, last_activity_at timestamp with time zone,
  last_authenticated_at timestamp with time zone, sign_in_method text, device_type text,
  approximate_location text, of_this_request boolean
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
           s.device_type, s.approximate_location, s.id = (SELECT platform.scope_session())
      FROM identity.session AS s
      JOIN identity.firm AS f ON f.id = s.firm_id
     WHERE s.firm_id = (SELECT platform.scope_firm()) AND s.account_id = (SELECT platform.scope_account())
       AND s.state = 'active'
       AND platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, listing.moment) IS NULL
       -- As the opener: a time that has not come yet, but for a clock that was set back.
       AND s.last_activity_at < listing.moment + interval '1 minute'
     ORDER BY s.last_activity_at DESC, s.id DESC
     LIMIT 50;
END
$$;

-- One session of the person. One of somebody else, one of another firm and none are one
-- answer, given by one statement. A session whose limits have passed has ended by them, and
-- is written so. To end the session of the scope is to sign out, and to end another is not:
-- the scope says which it is, and no caller.
CREATE FUNCTION platform.session_end(which uuid) RETURNS text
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
     SET state = 'ended', ended_at = transaction_timestamp(),
         end_cause = CASE WHEN passed IS NOT NULL THEN passed
                          WHEN s.id = (SELECT platform.scope_session()) THEN 'signed_out'
                          ELSE 'ended_by_self' END
   WHERE s.id = session_end.which;
  RETURN CASE WHEN passed IS NULL THEN 'ended' ELSE 'already' END;
END
$$;

GRANT EXECUTE ON FUNCTION platform.sessions_of_self(), platform.session_end(uuid) TO rcm_application, rcm_emergency;
-- migrate:down
