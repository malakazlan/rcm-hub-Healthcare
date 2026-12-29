-- owner: rcm_owner_files
-- migrate:up
-- How many bytes the open uploads of the firm still bring. A person sees their own uploads
-- alone, and the disk has to hold those of everybody. It is asked by the begin of an upload
-- alone, and lets one begin of a firm in at a time: until the transaction ends another waits
-- here, and then counts the upload that the first one made. The keys of the lock are two
-- int4 cut from the last eight bytes of the firm's uuid.
CREATE FUNCTION files.upload_bytes_awaited() RETURNS bigint
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := CASE WHEN platform.scope_is_of_staff() THEN platform.scope_firm() END;
BEGIN
  IF firm IS NULL THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(substr(uuid_send(firm), 9, 4)::integer, substr(uuid_send(firm), 13, 4)::integer);
  -- A statement of its own, which sees what was committed while the lock was waited for.
  RETURN (SELECT coalesce(sum(u.declared_size - u.bytes_stored), 0)::bigint
            FROM files.upload AS u
           WHERE u.firm_id = firm AND u.state = 'open' AND u.expires_at > clock_timestamp());
END
$$;

GRANT EXECUTE ON FUNCTION files.upload_bytes_awaited() TO rcm_application;
-- migrate:down
