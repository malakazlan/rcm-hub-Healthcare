-- owner: rcm_owner_tables
-- migrate:up
-- The list and the end of a session go by the limit of its firm. The functions name the firm of
-- the scope, as they do for the session itself.
CREATE POLICY rcm_owner_session_select ON identity.firm FOR SELECT TO rcm_owner_session USING (true);
GRANT SELECT (id, idle_limit_minutes) ON identity.firm TO rcm_owner_session;
-- migrate:down
