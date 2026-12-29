-- owner: rcm_owner_scope
-- migrate:up
-- The limit that a session had passed at a moment, the one that came first, or null. The one
-- place that holds the two: the idle one is the firm's and the absolute one is of all. A
-- session of which a value is missing has passed one.
-- It belongs to the owner of the opener, which reads the key of the scopes: nobody else may say
-- what it does there. And it runs with that owner's rights for those of sessions, so neither
-- runs what the other can change with rights of its own.
CREATE FUNCTION platform.session_limit(
  started_at timestamp with time zone, last_activity_at timestamp with time zone,
  idle_minutes smallint, moment timestamp with time zone
) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN moment < passes.idle AND moment < passes.absolute THEN NULL
    WHEN passes.idle <= passes.absolute THEN 'idle_limit'
    ELSE 'absolute_limit'
  END
  FROM (SELECT last_activity_at + make_interval(mins => idle_minutes) AS idle,
               started_at + interval '12 hours' AS absolute) AS passes
$$;
GRANT EXECUTE ON FUNCTION platform.session_limit(
  timestamp with time zone, timestamp with time zone, smallint, timestamp with time zone
) TO rcm_owner_session;
-- migrate:down
