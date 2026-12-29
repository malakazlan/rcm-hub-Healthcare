-- owner: rcm_owner_scope
-- migrate:up
-- The zone of the firm of the scope, for the two functions below. The kinds of scope that are
-- let through are listed: one that is added is not. No scope, one of the platform and a firm
-- without a zone, which is closed, are refused alike.
CREATE FUNCTION platform.scope_time_zone() RETURNS text
  LANGUAGE plpgsql STABLE PARALLEL RESTRICTED SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  zone text;
BEGIN
  IF platform.scope_kind() IN ('staff', 'job') THEN
    SELECT f.time_zone INTO zone FROM identity.firm AS f WHERE f.id = platform.scope_firm();
  END IF;
  IF zone IS NULL THEN
    RAISE EXCEPTION 'a local date is asked under the scope of a firm that has a time zone'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN zone;
END
$$;

-- Today for the firm of the scope: the local date of the time of the transaction, so that it is
-- one date from its beginning to its end.
CREATE FUNCTION platform.firm_today() RETURNS date
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN platform.local_date(platform.scope_time_zone(), transaction_timestamp());

-- The first instant of a date for the firm of the scope, also where midnight does not exist:
-- the time a gap later is then the first one.
CREATE FUNCTION platform.firm_midnight(day date) RETURNS timestamp with time zone
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN platform.local_instant(platform.scope_time_zone(), day, '00:00');

GRANT EXECUTE ON FUNCTION platform.firm_today(), platform.firm_midnight(date)
  TO rcm_application, rcm_emergency, rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
