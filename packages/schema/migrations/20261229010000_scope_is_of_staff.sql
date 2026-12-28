-- owner: rcm_owner_scope
-- migrate:up
-- Whether the scope was opened by a member of the staff. Every policy of a role that logs in
-- for people asks it, whatever it asks beside: such a policy was written for a person's
-- request, and a scope of a job, of the platform or of anybody else holds more than one gives,
-- or has a role and policies of its own (records 002, 003 and 048). Here is the one list of
-- the kinds, and it says who is let through: a kind that is added is not. Without a scope the
-- answer is null, which a policy takes as no.
CREATE FUNCTION platform.scope_is_of_staff() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN platform.scope_kind() = 'staff';

GRANT EXECUTE ON FUNCTION platform.scope_is_of_staff() TO rcm_application, rcm_emergency;
-- migrate:down
