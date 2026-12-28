-- owner: rcm_owner_queue
-- migrate:up
-- Holds the envelope of a platform step to the end of the transaction, and says whether it
-- does: only while the step waits under the lease with this hash. It is what queue.step_hold
-- is for the steps of the firms: the opener of the step's scope calls it and nobody else, and
-- a row that another transaction holds is waited for and then judged as it has become. How it
-- finds the row is set by the opener, whose settings hold in here too.
CREATE FUNCTION queue.platform_step_hold(step uuid, hash bytea) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM FROM queue.platform_step AS s
    WHERE s.id = platform_step_hold.step AND s.lease_hash = platform_step_hold.hash AND s.state = 'ready'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;
GRANT EXECUTE ON FUNCTION queue.platform_step_hold(uuid, bytea) TO rcm_owner_scope;
-- migrate:down
