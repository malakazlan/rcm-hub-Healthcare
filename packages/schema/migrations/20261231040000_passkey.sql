-- owner: rcm_owner_tables
-- migrate:up
-- A passkey of a person of the firm (P1 section 4): what its authenticator is known by, the key
-- that its answers are held against, and the counter of its last use. Nothing enrols one yet.
CREATE TABLE identity.passkey (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  -- In its one form: base64url without padding.
  credential_identifier text NOT NULL CONSTRAINT passkey_credential_identifier CHECK (
    credential_identifier ~ '^[A-Za-z0-9_-]+$' AND pg_catalog.length(credential_identifier) <= 1400),
  public_key bytea NOT NULL CONSTRAINT passkey_public_key CHECK (
    pg_catalog.octet_length(public_key) BETWEEN 1 AND 1024),
  -- As the authenticator says it, which nobody has proven.
  authenticator_model text CONSTRAINT passkey_authenticator_model CHECK (
    authenticator_model ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  signature_count bigint NOT NULL CONSTRAINT passkey_signature_count CHECK (signature_count >= 0),
  transports text[] NOT NULL CONSTRAINT passkey_transports CHECK (
    transports <@ ARRAY['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']),
  backup_eligible boolean NOT NULL,
  backup_state boolean NOT NULL,
  -- Only one that can be synced is.
  CONSTRAINT passkey_backup CHECK (backup_eligible OR NOT backup_state),
  enrolled_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  device_name text CONSTRAINT passkey_device_name CHECK (
    pg_catalog.length(device_name) BETWEEN 1 AND 100),
  last_used_at timestamp with time zone,
  version integer NOT NULL DEFAULT 1 CONSTRAINT passkey_version CHECK (version > 0),
  -- A sign-in finds it by the first of the two.
  CONSTRAINT passkey_once UNIQUE (credential_identifier, firm_id),
  CONSTRAINT passkey_account
    FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id)
);
ALTER TABLE identity.passkey ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_scope_select ON identity.passkey FOR SELECT TO rcm_owner_scope USING (true);
CREATE POLICY rcm_owner_session_select ON identity.passkey FOR SELECT TO rcm_owner_session USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_session_update ON identity.passkey FOR UPDATE TO rcm_owner_session USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, account_id, credential_identifier) ON identity.passkey TO rcm_owner_scope;
GRANT SELECT (id, firm_id, account_id, public_key, signature_count, backup_eligible, version) ON identity.passkey TO rcm_owner_session;
GRANT UPDATE (signature_count, backup_state, last_used_at, version) ON identity.passkey TO rcm_owner_session;
-- migrate:down
