-- owner: rcm_owner_tables
-- migrate:up
-- They change nothing of a session but its end, and only in the firm of the scope.
CREATE POLICY rcm_owner_session_update ON identity.session FOR UPDATE TO rcm_owner_session USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (state, ended_at, end_cause) ON identity.session TO rcm_owner_session;
-- migrate:down
