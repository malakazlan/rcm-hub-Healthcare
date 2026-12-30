-- owner: rcm_owner_tables
-- migrate:up
-- The login that signs people in, beside its four functions; and the owner of sessions may add
-- one, of the firm of the scope.
GRANT USAGE ON SCHEMA platform TO rcm_sign_in;
CREATE POLICY rcm_owner_session_insert ON identity.session FOR INSERT TO rcm_owner_session WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON identity.session TO rcm_owner_session;
-- The two events of a sign-in, and why one fails: the words of the passkey package, and that the
-- account or its firm may not. They come with the functions that write them, so that no order of
-- a release lets those fail.
INSERT INTO audit.action (code, class, detail_keys) VALUES
  ('session.signed_in', 'other', '{ended_session}'), ('session.sign_in_failed', 'other', '{}');
INSERT INTO audit.reason_code (code) VALUES
  ('origin'), ('relying_party'), ('challenge'), ('user_verification'), ('signature'), ('counter'),
  ('backup'), ('form'), ('algorithm'), ('account_state');
-- migrate:down
