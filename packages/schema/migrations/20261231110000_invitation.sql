-- owner: rcm_owner_tables
-- migrate:up
-- Whom a firm invites (FR-P1-003, FR-P1-006). The hashes of its token and of its code are there
-- from an attempt to send it on (FR-P1-196), and no role that logs in reads them.
CREATE TABLE identity.invitation (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  email_address text NOT NULL,
  account_kind text NOT NULL,
  role_code text,
  role_side text,
  invited_by uuid NOT NULL,
  -- When it was made: sending it again moves the time at which it ends, and never this.
  invited_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
  token_hash bytea,
  code_hash text,
  attempts smallint NOT NULL DEFAULT 0,
  expires_at timestamp with time zone NOT NULL,
  state text NOT NULL,
  account_id uuid,
  version integer NOT NULL DEFAULT 1,
  -- One mailbox, in the one way that it is written here: small letters, no dot at the end, and
  -- nothing that the head of a mail could read as another address. The server asks the same.
  CONSTRAINT invitation_email_address CHECK (
    pg_catalog.length(email_address) <= 254
    AND email_address COLLATE "C" ~ '^(?=.{1,64}@)[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?![0-9]+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  CONSTRAINT invitation_account_kind CHECK (account_kind IN ('firm_user', 'client_user')),
  CONSTRAINT invitation_role_whole CHECK ((role_code IS NULL) = (role_side IS NULL)),
  CONSTRAINT invitation_role_side CHECK (
    role_side IN ('firm', 'client') AND (role_side = 'firm') = (account_kind = 'firm_user')),
  CONSTRAINT invitation_role FOREIGN KEY (role_code, role_side) REFERENCES identity.role_key (code, side),
  CONSTRAINT invitation_inviter FOREIGN KEY (firm_id, invited_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT invitation_token_hash CHECK (pg_catalog.octet_length(token_hash) = 32),
  CONSTRAINT invitation_code_hash CHECK (
    (code_hash IS NULL) = (token_hash IS NULL) AND pg_catalog.length(code_hash) BETWEEN 1 AND 200),
  CONSTRAINT invitation_attempts CHECK (attempts BETWEEN 0 AND 5),
  CONSTRAINT invitation_state CHECK (state IN ('pending', 'sent_again', 'accepted', 'revoked', 'expired')),
  CONSTRAINT invitation_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id),
  CONSTRAINT invitation_accepted CHECK ((account_id IS NOT NULL) = (state = 'accepted')),
  CONSTRAINT invitation_version CHECK (version > 0),
  -- The hash first: an invitation is found by it before its firm is known.
  CONSTRAINT invitation_token UNIQUE (token_hash, firm_id)
);
-- One open invitation of an address in a firm.
CREATE UNIQUE INDEX invitation_open ON identity.invitation (firm_id, email_address) WHERE state IN ('pending', 'sent_again');
CREATE INDEX invitation_inviter_open ON identity.invitation (firm_id, invited_by) WHERE state IN ('pending', 'sent_again');
-- How many a firm made in a day.
CREATE INDEX invitation_made ON identity.invitation (firm_id, invited_at);
ALTER TABLE identity.invitation ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.invitation FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (select platform.scope_reaches('user.invite', null)) and (select platform.scope_is_of_staff()));
CREATE POLICY rcm_owner_access_select ON identity.invitation FOR SELECT TO rcm_owner_access USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_scope_select ON identity.invitation FOR SELECT TO rcm_owner_scope USING (true);
CREATE POLICY rcm_owner_access_insert ON identity.invitation FOR INSERT TO rcm_owner_access WITH CHECK (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_access_update ON identity.invitation FOR UPDATE TO rcm_owner_access USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT (id, firm_id, email_address, account_kind, role_code, role_side, invited_by, invited_at, attempts, expires_at, state, account_id, version) ON identity.invitation TO rcm_application;
GRANT SELECT (id, firm_id, email_address, state, expires_at, invited_at, version) ON identity.invitation TO rcm_owner_access;
GRANT SELECT (token_hash) ON identity.invitation TO rcm_owner_scope;
GRANT INSERT ON identity.invitation TO rcm_owner_access;
GRANT UPDATE (state, token_hash, code_hash, attempts, expires_at, version) ON identity.invitation TO rcm_owner_access;
INSERT INTO audit.record_type (code, of_practice) VALUES ('invitation', false);
-- migrate:down
