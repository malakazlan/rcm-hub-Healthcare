-- owner: rcm_owner_queue
-- migrate:up
-- Holds the envelope of a step to the end of the transaction, and says whether it does: only
-- while the step waits under the lease with this hash. The function that opens the scope of a
-- step calls it last, and nobody else does: the owner of the queue stays the only role that
-- can lock a row of it. A row that another transaction holds is waited for, as long as the
-- caller waits for a lock, and is then judged as it has become.
CREATE FUNCTION queue.step_hold(step uuid, hash bytea) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM FROM queue.step AS s
    WHERE s.id = step_hold.step AND s.lease_hash = step_hold.hash AND s.state = 'ready'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;
GRANT EXECUTE ON FUNCTION queue.step_hold(uuid, bytea) TO rcm_owner_scope;
-- migrate:down
