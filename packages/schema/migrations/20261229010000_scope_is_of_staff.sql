-- owner: rcm_owner_scope
-- migrate:up
-- Whether the scope was opened by a member of the staff. Every policy of a role that logs in
-- asks it, whatever it asks beside. The two roles there are, application and emergency, are
-- held by the "Staff interface processes" and by the "Staff interface, for a firm user with a
-- live emergency grant" (record 003 point 1), and an emergency opens with "the firm user's raw
-- staff session token" (record 002 point 2); the portal, the operator and the jobs have roles
-- of their own. Here is the one list of the kinds, and it says who is let through: a kind that
-- is added is not. Without a scope the answer is null, which a policy takes as no.
CREATE FUNCTION platform.scope_is_of_staff() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN platform.scope_kind() = 'staff';

GRANT EXECUTE ON FUNCTION platform.scope_is_of_staff() TO rcm_application, rcm_emergency;
-- migrate:down
