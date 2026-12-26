-- owner: rcm_owner_tables
-- migrate:up
-- One row for each change that was sent with a key, added in the transaction of the change.
-- The key itself is nowhere in it: the client holds it, and both hashes are made with it.
CREATE TABLE platform.request_key (
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  key_hash bytea NOT NULL CHECK (pg_catalog.octet_length(key_hash) = 32),
  operation text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
                                 AND pg_catalog.length(operation) <= 80),
  input_hash bytea NOT NULL CHECK (pg_catalog.octet_length(input_hash) = 32),
  -- Empty until the change is settled.
  outcome text CHECK (outcome ~ '^[a-z_]{1,40}$'),
  made jsonb CHECK (pg_catalog.jsonb_typeof(made) = 'object'
                    AND pg_catalog.octet_length(made::text) <= 4096),
  created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (firm_id, account_id, key_hash),
  FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id),
  CHECK ((outcome IS NULL) = (made IS NULL))
);
ALTER TABLE platform.request_key ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON platform.request_key FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()));
CREATE POLICY rcm_application_insert ON platform.request_key FOR INSERT TO rcm_application WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()));
CREATE POLICY rcm_application_update ON platform.request_key FOR UPDATE TO rcm_application USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account())) WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()));
GRANT SELECT ON platform.request_key TO rcm_application;
GRANT INSERT (firm_id, account_id, key_hash, operation, input_hash, outcome, made) ON platform.request_key TO rcm_application;
GRANT UPDATE (outcome, made) ON platform.request_key TO rcm_application;
-- migrate:down
