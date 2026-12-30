-- owner: rcm_owner_tables
-- migrate:up
-- Whether a role is one of a firm and in force, by which release, and whether it holds a permission
-- that asks for a second person, in its own cell or for whoever holds it.
GRANT SELECT (code, side) ON identity.role_key TO rcm_owner_access;
GRANT SELECT (id, code, release, state) ON identity.role TO rcm_owner_access;
GRANT SELECT (role_id, permission_id, second_person) ON identity.role_permission TO rcm_owner_access;
GRANT SELECT (id, state, second_person) ON identity.permission TO rcm_owner_access;
-- migrate:down
