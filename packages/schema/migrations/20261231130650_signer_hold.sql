-- owner: rcm_owner_access
-- migrate:up
-- Holds the account of who signs in until the transaction ends, so that its state is that of the
-- end of the sign-in: a change of it waits, and then finds the session. The owner of access has the
-- right to lock an account already, and no function changes one with it. Before the passkey.
CREATE FUNCTION platform.signer_hold(account uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM FROM identity.account AS a
    WHERE a.id = signer_hold.account AND a.firm_id = (SELECT platform.scope_firm())
      FOR SHARE;
END
$$;
GRANT EXECUTE ON FUNCTION platform.signer_hold(uuid) TO rcm_owner_scope;
-- migrate:down
