-- owner: rcm_owner_scope
-- migrate:up
-- Whether a token is that of an invitation, of whichever firm: the owner that writes invitations
-- sees those of the firm of the scope alone, and is told of another no more than this.
CREATE FUNCTION platform.invitation_token_known(token_hash bytea) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT FROM identity.invitation AS i WHERE i.token_hash = invitation_token_known.token_hash
  );
GRANT EXECUTE ON FUNCTION platform.invitation_token_known(bytea) TO rcm_owner_access;
-- migrate:down
