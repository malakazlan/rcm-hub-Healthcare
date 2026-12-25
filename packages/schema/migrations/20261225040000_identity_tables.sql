-- owner: rcm_owner_tables
-- migrate:up
CREATE SCHEMA identity;
GRANT USAGE ON SCHEMA identity TO rcm_application, rcm_owner_scope;

-- The tenant. Its id is the firm_id of every row of a customer.
CREATE TABLE identity.firm (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  state text NOT NULL CHECK (state IN ('setup', 'active', 'suspended_contract', 'suspended_security', 'leaving', 'closed')),
  restricted_administration boolean,
  created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((state = 'closed') = (restricted_administration IS NULL))
);
ALTER TABLE identity.firm ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.firm FOR SELECT TO rcm_application USING (id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_scope_select ON identity.firm FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT ON identity.firm TO rcm_application;
GRANT SELECT (id, state, restricted_administration) ON identity.firm TO rcm_owner_scope;

-- Its id is the practice_id of every row of a practice.
CREATE TABLE identity.practice (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  state text NOT NULL CHECK (state IN ('setup', 'active', 'archived', 'deleting')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (firm_id, id)
);
ALTER TABLE identity.practice ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.practice FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and ((select platform.scope_all()) or id = any((select platform.scope_practices())::uuid[])));
GRANT SELECT ON identity.practice TO rcm_application;

-- One person in one firm.
CREATE TABLE identity.account (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  kind text NOT NULL CHECK (kind IN ('firm_user', 'client_user', 'restoration')),
  state text NOT NULL CHECK (state IN ('active', 'suspended', 'disabled', 'frozen', 'deactivated')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (firm_id, id),
  UNIQUE (firm_id, id, kind)
);
ALTER TABLE identity.account ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.account FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and id = (select platform.scope_account()));
CREATE POLICY rcm_owner_scope_select ON identity.account FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT ON identity.account TO rcm_application;
GRANT SELECT (id, firm_id, kind, state) ON identity.account TO rcm_owner_scope;

-- Only the hash of the token is kept, and no role that logs in reads it (record 004).
CREATE TABLE identity.session (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  identifier_hash bytea NOT NULL CHECK (pg_catalog.length(identifier_hash) = 32),
  started_at timestamp with time zone NOT NULL,
  last_activity_at timestamp with time zone NOT NULL,
  last_authenticated_at timestamp with time zone NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'ended')),
  ended_at timestamp with time zone,
  -- The hash first: a session is found by it before its firm is known. The firm stands in
  -- the key as in every key of a firm's table; 32 bytes of chance do not meet twice.
  UNIQUE (identifier_hash, firm_id),
  FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
  CHECK (pg_catalog.isfinite(started_at) AND pg_catalog.isfinite(last_activity_at)
         AND last_activity_at >= started_at)
);
CREATE INDEX session_active ON identity.session (firm_id, account_id) WHERE state = 'active';
ALTER TABLE identity.session ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_scope_select ON identity.session FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state) ON identity.session TO rcm_owner_scope;

-- The shipped lists of permissions and roles, which every firm reads.
CREATE TABLE identity.permission_key (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z_]*(\.[a-z_]+)+$' AND pg_catalog.length(name) <= 80),
  permission_group text NOT NULL CHECK (permission_group IN ('own', 'read', 'work', 'quality', 'approval', 'take_out', 'settings', 'administration', 'compliance', 'client', 'operator')),
  UNIQUE (name, permission_group)
);
GRANT SELECT ON identity.permission_key TO rcm_application;
GRANT SELECT ON identity.permission_key TO rcm_owner_scope;

CREATE TABLE identity.permission (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  name text NOT NULL,
  allows text NOT NULL CHECK (pg_catalog.length(allows) <= 400),
  permission_group text NOT NULL,
  data_class text NOT NULL CHECK (pg_catalog.length(data_class) <= 10),
  grantable text NOT NULL CHECK (grantable IN ('yes', 'role_only', 'no')),
  widest_scope text CHECK (widest_scope IN ('own', 'team', 'assigned', 'firm')),
  agent boolean NOT NULL,
  release text NOT NULL CHECK (pg_catalog.length(release) <= 40),
  state text NOT NULL CHECK (state IN ('in_force', 'replaced', 'withdrawn')),
  FOREIGN KEY (name, permission_group) REFERENCES identity.permission_key (name, permission_group),
  UNIQUE (name, release)
);
CREATE UNIQUE INDEX permission_in_force ON identity.permission (name) WHERE state = 'in_force';
GRANT SELECT ON identity.permission TO rcm_application;
GRANT SELECT ON identity.permission TO rcm_owner_scope;

CREATE TABLE identity.role_key (
  code text PRIMARY KEY CHECK (code ~ '^[a-z_]+$' AND pg_catalog.length(code) <= 40),
  side text NOT NULL CHECK (side IN ('firm', 'client', 'operator')),
  UNIQUE (code, side)
);
GRANT SELECT ON identity.role_key TO rcm_application;
GRANT SELECT ON identity.role_key TO rcm_owner_scope;

CREATE TABLE identity.role (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  code text NOT NULL REFERENCES identity.role_key (code),
  name text NOT NULL CHECK (pg_catalog.length(name) <= 80),
  version integer NOT NULL CHECK (version > 0),
  release text NOT NULL CHECK (pg_catalog.length(release) <= 40),
  state text NOT NULL CHECK (state IN ('in_force', 'replaced', 'withdrawn')),
  UNIQUE (code, version)
);
CREATE UNIQUE INDEX role_in_force ON identity.role (code) WHERE state = 'in_force';
GRANT SELECT ON identity.role TO rcm_application;
GRANT SELECT ON identity.role TO rcm_owner_scope;

CREATE TABLE identity.role_permission (
  role_id uuid NOT NULL REFERENCES identity.role (id),
  permission_id uuid NOT NULL REFERENCES identity.permission (id),
  scope_mark text NOT NULL CHECK (scope_mark IN ('own', 'team', 'assigned', 'assigned_listed_kinds', 'firm', 'platform', 'support_grant', 'emergency_grant', 'manager_preset')),
  second_person boolean NOT NULL,
  PRIMARY KEY (role_id, permission_id)
);
GRANT SELECT ON identity.role_permission TO rcm_application;
GRANT SELECT ON identity.role_permission TO rcm_owner_scope;

-- Who holds which role. A side and a kind that do not belong together are refused.
CREATE TABLE identity.role_grant (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  account_kind text NOT NULL CHECK (account_kind IN ('firm_user', 'client_user')),
  role_code text NOT NULL,
  role_side text NOT NULL CHECK (role_side IN ('firm', 'client')),
  state text NOT NULL CHECK (state IN ('in_force', 'ended')),
  given_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
  ended_at timestamp with time zone,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  FOREIGN KEY (firm_id, account_id, account_kind) REFERENCES identity.account (firm_id, id, kind),
  FOREIGN KEY (role_code, role_side) REFERENCES identity.role_key (code, side),
  CHECK ((role_side = 'firm') = (account_kind = 'firm_user')),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL))
);
CREATE INDEX role_grant_account ON identity.role_grant (firm_id, account_id) WHERE state = 'in_force';
ALTER TABLE identity.role_grant ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.role_grant FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (select platform.scope_has('user.role.assign')));
CREATE POLICY rcm_owner_scope_select ON identity.role_grant FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT ON identity.role_grant TO rcm_application;
GRANT SELECT (firm_id, account_id, account_kind, role_code, role_side, state) ON identity.role_grant TO rcm_owner_scope;

-- Which practices a user works for: the explicit "all", or one named practice a row.
CREATE TABLE identity.practice_assignment (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  -- Practices are assigned to a user of the firm; a client user has one practice by its account.
  account_kind text NOT NULL DEFAULT 'firm_user' CHECK (account_kind = 'firm_user'),
  all_practices boolean NOT NULL,
  practice_id uuid,
  state text NOT NULL CHECK (state IN ('in_force', 'ended')),
  given_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
  ended_at timestamp with time zone,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  FOREIGN KEY (firm_id, account_id, account_kind) REFERENCES identity.account (firm_id, id, kind),
  FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CHECK (all_practices = (practice_id IS NULL)),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL))
);
CREATE UNIQUE INDEX practice_assignment_named ON identity.practice_assignment (firm_id, account_id, practice_id) WHERE state = 'in_force' AND NOT all_practices;
CREATE UNIQUE INDEX practice_assignment_all ON identity.practice_assignment (firm_id, account_id) WHERE state = 'in_force' AND all_practices;
ALTER TABLE identity.practice_assignment ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.practice_assignment FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (select platform.scope_has('practice.assign')));
CREATE POLICY rcm_owner_scope_select ON identity.practice_assignment FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT ON identity.practice_assignment TO rcm_application;
GRANT SELECT (firm_id, account_id, all_practices, practice_id, state) ON identity.practice_assignment TO rcm_owner_scope;

-- Whether patient data may be viewed from abroad: for the firm, and for one practice.
CREATE TABLE identity.location_setting (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  level text NOT NULL CHECK (level IN ('firm', 'practice')),
  practice_id uuid,
  matter text NOT NULL CHECK (matter IN ('viewing', 'release_and_save')),
  allowed boolean NOT NULL,
  state text NOT NULL CHECK (state IN ('in_force', 'replaced')),
  in_force_from timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
  version integer NOT NULL CHECK (version > 0),
  FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CHECK ((level = 'practice') = (practice_id IS NOT NULL)),
  CHECK (matter = 'viewing' OR level = 'practice')
);
CREATE UNIQUE INDEX location_setting_in_force ON identity.location_setting (firm_id, level, practice_id, matter) NULLS NOT DISTINCT WHERE state = 'in_force';
ALTER TABLE identity.location_setting ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON identity.location_setting FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (select platform.scope_has('firm.location.manage')));
CREATE POLICY rcm_owner_scope_select ON identity.location_setting FOR SELECT TO rcm_owner_scope USING (true);
GRANT SELECT ON identity.location_setting TO rcm_application;
GRANT SELECT (firm_id, level, practice_id, matter, allowed, state) ON identity.location_setting TO rcm_owner_scope;

-- migrate:down
