-- owner: rcm_owner_tables
-- migrate:up
-- The short-lived store (record 056): what is good once and for minutes, by hash alone.
CREATE SCHEMA short;
GRANT USAGE ON SCHEMA short TO rcm_owner_short;

-- A value that a browser is given and has to answer once, with the hash of the value that its
-- cookie holds beside it. It is of no firm: nobody knows yet who will answer.
CREATE TABLE short.challenge (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  kind text NOT NULL CONSTRAINT challenge_kind CHECK (
    kind IN ('passkey_sign_in', 'approval', 'sign_on_request', 'sign_on_response')),
  value_hash bytea NOT NULL CONSTRAINT challenge_value_hash CHECK (
    pg_catalog.octet_length(value_hash) = 32),
  pre_session_hash bytea NOT NULL CONSTRAINT challenge_pre_session_hash CHECK (
    pg_catalog.octet_length(pre_session_hash) = 32),
  expires_at timestamp with time zone NOT NULL,
  -- The session that is to come of the one who spent it, until that is done: then the row goes.
  spent_by uuid,
  CONSTRAINT challenge_once UNIQUE (value_hash),
  CONSTRAINT challenge_spent_by UNIQUE (spent_by)
);
-- For the count of those that are live, and to find those that are not.
CREATE INDEX challenge_by_expiry ON short.challenge (expires_at);
ALTER TABLE short.challenge ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_short_select ON short.challenge FOR SELECT TO rcm_owner_short USING (true);
CREATE POLICY rcm_owner_short_insert ON short.challenge FOR INSERT TO rcm_owner_short WITH CHECK (true);
CREATE POLICY rcm_owner_short_update ON short.challenge FOR UPDATE TO rcm_owner_short USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_short_delete ON short.challenge FOR DELETE TO rcm_owner_short USING (true);
GRANT SELECT ON short.challenge TO rcm_owner_short;
GRANT INSERT ON short.challenge TO rcm_owner_short;
GRANT UPDATE ON short.challenge TO rcm_owner_short;
GRANT DELETE ON short.challenge TO rcm_owner_short;
-- migrate:down
