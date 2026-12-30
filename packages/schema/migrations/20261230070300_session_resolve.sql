-- owner: rcm_owner_scope
-- migrate:up
-- Whose session a raw token names, asked before a request is read (record 004): a row for one
-- that is live, and none for everything else, with no word why. It keeps the time of the last
-- input, at most once in 10 seconds, and ends a session that is past its limit, with its event.
-- It opens nothing: what follows a row asks the opener, which asks all of this again.
CREATE FUNCTION platform.session_resolve(token text, host text, activity boolean) RETURNS TABLE (
  session_id uuid, firm_id uuid, account_id uuid, class text
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- As in the opener: a name without its owner is the column's.
#variable_conflict use_column
<<resolver>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
  found_now record;
  cause text;
BEGIN
  -- IS NOT TRUE: a null is none of them. The other hosts come with their modules.
  IF (session_resolve.token ~ '^[A-Za-z0-9_-]{43}$' AND session_resolve.host = 'staff'
      AND session_resolve.activity IS NOT NULL) IS NOT TRUE THEN
    RETURN;
  END IF;

  -- One read, with no lock, and by the rules of the opener but for the limits: whatever is wrong,
  -- nothing is written.
  SELECT s.id, s.firm_id, s.account_id, s.last_activity_at, f.idle_limit_minutes,
         platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, resolver.moment) AS passed
    INTO resolver.found_now
    FROM identity.session s
    JOIN identity.account a ON a.firm_id = s.firm_id AND a.id = s.account_id
    JOIN identity.firm f ON f.id = s.firm_id
   WHERE s.identifier_hash = sha256(convert_to(session_resolve.token, 'UTF8'))
     AND s.state = 'active'
     AND s.last_activity_at < resolver.moment + interval '1 minute'
     AND (SELECT count(*) FROM identity.session twin
           WHERE twin.identifier_hash = s.identifier_hash) = 1
     AND a.kind = 'firm_user' AND a.state = 'active'
     AND f.state <> 'closed';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Each write is under a scope of the session's firm, which holds nobody and no permission, and
  -- it is written first: a lock gives the transaction its identifier, and the writer refuses one
  -- that has it. That such a scope comes of the platform keeps the functions of a person shut.
  IF found_now.passed IS NOT NULL THEN
    PERFORM platform.scope_write(found_now.firm_id, NULL, 'staff', 'platform', false, '{}', '{}', '{}',
      found_now.id, 'session.limit');
    cause := platform.session_end_at_limit(found_now.id);
    IF cause IS NOT NULL THEN
      PERFORM platform.audit_append('session.ended_at_limit', 'done', record_type => 'session',
        record => found_now.id, detail => jsonb_build_object('cause', cause), session => found_now.id);
    END IF;
    RETURN;
  END IF;

  IF session_resolve.activity AND found_now.last_activity_at < resolver.moment - interval '10 seconds' THEN
    PERFORM platform.scope_write(found_now.firm_id, NULL, 'staff', 'platform', false, '{}', '{}', '{}',
      found_now.id, 'session.activity');
    -- One that is lost with the server ends a session early, and that is all: it waits for no disk.
    PERFORM set_config('synchronous_commit', 'off', true);
    -- Asked again, for the row can have been waited for: a session that has ended or passed its
    -- limit meanwhile is not used once more.
    UPDATE identity.session AS s SET last_activity_at = clock_timestamp()
     WHERE s.id = resolver.found_now.id AND s.state = 'active'
       AND s.last_activity_at < resolver.moment - interval '10 seconds'
       AND platform.session_limit(s.started_at, s.last_activity_at, resolver.found_now.idle_limit_minutes,
             clock_timestamp()) IS NULL;
    -- Nothing was written: another call used it and it is live, or it is a session no more.
    IF NOT FOUND AND NOT EXISTS (
      SELECT FROM identity.session AS s
       WHERE s.id = resolver.found_now.id AND s.state = 'active'
         AND platform.session_limit(s.started_at, s.last_activity_at, resolver.found_now.idle_limit_minutes,
               clock_timestamp()) IS NULL) THEN
      RETURN;
    END IF;
  END IF;
  session_id := found_now.id;
  firm_id := found_now.firm_id;
  account_id := found_now.account_id;
  class := 'staff';
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION platform.session_resolve(text, text, boolean) TO rcm_resolve;
-- migrate:down
