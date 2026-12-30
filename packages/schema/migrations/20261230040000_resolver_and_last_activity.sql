-- owner: rcm_owner_tables
-- migrate:up
-- The login that asks whose session a token names (record 004), beside its one function. And the
-- owner of that function may write when a session was last used: of a session of the firm of the
-- scope, as every owner, and nothing else of it.
GRANT USAGE ON SCHEMA platform TO rcm_resolve;
CREATE POLICY rcm_owner_scope_update ON identity.session FOR UPDATE TO rcm_owner_scope USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (last_activity_at) ON identity.session TO rcm_owner_scope;
-- The action of an end that nobody asked for. It comes with the function that writes it, so that
-- no order of a release lets that one fail.
INSERT INTO audit.action (code, class, detail_keys) VALUES ('session.ended_at_limit', 'other', '{cause}');
-- migrate:down
