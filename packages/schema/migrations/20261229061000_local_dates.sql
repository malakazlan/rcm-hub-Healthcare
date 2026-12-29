-- owner: rcm_owner_scope
-- migrate:up
-- The only converters between an instant and a local date (record 038). They read no table and
-- nothing of the session: its own time zone does not matter. Stable, for the data of the zones
-- changes with the server. A zone is compared as text with the seven of NFR-RES-17 before
-- anything is converted.
CREATE FUNCTION platform.local_date(zone text, at timestamp with time zone) RETURNS date
  LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  day date;
BEGIN
  IF (zone IN ('America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
               'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu')) IS NOT TRUE THEN
    RAISE EXCEPTION 'the time zone is not one of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- What is before 2000 in UTC is before it in each of the seven too, and a time at the very
  -- beginning of what can be stored has no local date.
  IF at >= '2000-01-01 00:00:00+00' THEN
    day := (at AT TIME ZONE zone)::date;
  END IF;
  IF (day BETWEEN '2000-01-01' AND '2100-12-31') IS NOT TRUE THEN
    RAISE EXCEPTION 'the instant is not of a date from 2000 to 2100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN day;
END
$$;

CREATE FUNCTION platform.local_instant(zone text, day date, at time without time zone)
  RETURNS timestamp with time zone
  LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  instant timestamp with time zone;
  earlier timestamp with time zone;
BEGIN
  IF (zone IN ('America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
               'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu')) IS NOT TRUE THEN
    RAISE EXCEPTION 'the time zone is not one of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- 24:00 is a value of the type, and the beginning of another day.
  IF (day BETWEEN '2000-01-01' AND '2100-12-31' AND at < '24:00') IS NOT TRUE THEN
    RAISE EXCEPTION 'not a time of a date from 2000 to 2100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- PostgreSQL gives a time that does not exist as the one a gap later, and the later instant
  -- of a time that comes twice. The clocks of the seven go back by one hour: when the instant
  -- an hour earlier reads the same, it is the first of the two.
  instant := (day + at) AT TIME ZONE zone;
  earlier := instant - interval '1 hour';
  RETURN CASE WHEN earlier AT TIME ZONE zone = day + at THEN earlier ELSE instant END;
END
$$;

GRANT EXECUTE ON FUNCTION
  platform.local_date(text, timestamp with time zone),
  platform.local_instant(text, date, time without time zone)
  TO rcm_application, rcm_emergency, rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
