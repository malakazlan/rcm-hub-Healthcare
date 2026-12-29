-- owner: rcm_owner_tables
-- migrate:up
-- A session is listed and ended by the functions of one owner alone (record 004), which
-- never read the hash of a token.
GRANT USAGE ON SCHEMA identity TO rcm_owner_session;
CREATE POLICY rcm_owner_session_select ON identity.session FOR SELECT TO rcm_owner_session USING (true);
GRANT SELECT (id, firm_id, account_id, started_at, last_activity_at, last_authenticated_at, state, sign_in_method, device_type, approximate_location) ON identity.session TO rcm_owner_session;
INSERT INTO audit.record_type (code, of_practice) VALUES ('session', false);
-- migrate:down
