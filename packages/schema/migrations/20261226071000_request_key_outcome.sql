-- owner: rcm_owner_tables
-- migrate:up
-- What a change that was sent with a key answered: one row for its key, added in the same
-- transaction. A key is settled when its outcome is here, and an outcome does not change.
CREATE TABLE platform.request_key_outcome (
  firm_id uuid NOT NULL,
  account_id uuid NOT NULL,
  key_hash bytea NOT NULL,
  outcome text NOT NULL CHECK (outcome ~ '^[a-z_]{1,40}$'),
  made jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(made) = 'object'
                             AND pg_catalog.octet_length(made::text) <= 4096),
  settled_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (firm_id, account_id, key_hash),
  -- The key leads to the account and the firm.
  FOREIGN KEY (firm_id, account_id, key_hash)
    REFERENCES platform.request_key (firm_id, account_id, key_hash)
);
ALTER TABLE platform.request_key_outcome ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON platform.request_key_outcome FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()));
CREATE POLICY rcm_application_insert ON platform.request_key_outcome FOR INSERT TO rcm_application WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()));
GRANT SELECT ON platform.request_key_outcome TO rcm_application;
GRANT INSERT (firm_id, account_id, key_hash, outcome, made) ON platform.request_key_outcome TO rcm_application;
-- migrate:down
