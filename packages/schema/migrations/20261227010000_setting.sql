-- owner: rcm_owner_tables
-- migrate:up
CREATE SCHEMA settings;
GRANT USAGE ON SCHEMA settings TO rcm_application, rcm_emergency;

-- A firm's own values for the settings of the product: one row for each value that was ever
-- set. The highest version of a key and its target is in force; without a row the default of
-- the catalogue is. No row is changed or removed, so what was in force can always be shown.
-- The application states neither who set a value nor that a release wrote it: its rows are of
-- a person, the account of the scope. Whether a change weakens is stated by it, because the
-- direction of a setting is in the catalogue and nothing here can judge it.
CREATE TABLE settings.setting (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  key text NOT NULL CONSTRAINT setting_key CHECK (
    key ~ '^[a-z][a-z0-9_.]*$' AND pg_catalog.length(key) BETWEEN 3 AND 100),
  -- Empty for a value of the whole firm.
  practice_id uuid,
  value text NOT NULL CONSTRAINT setting_value CHECK (pg_catalog.length(value) BETWEEN 1 AND 2000),
  version integer NOT NULL CONSTRAINT setting_version_number CHECK (version > 0),
  replaced_version integer NOT NULL,
  weakens boolean NOT NULL,
  reason text NOT NULL CONSTRAINT setting_reason CHECK (pg_catalog.length(reason) BETWEEN 1 AND 1000),
  written_by text NOT NULL DEFAULT 'person' CONSTRAINT setting_written_by CHECK (written_by IN ('person', 'release')),
  set_by uuid DEFAULT platform.scope_account(),
  in_force_from timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT setting_replaced_version CHECK (replaced_version = version - 1),
  CONSTRAINT setting_set_by CHECK ((written_by = 'person') = (set_by IS NOT NULL)),
  CONSTRAINT setting_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT setting_account
    FOREIGN KEY (firm_id, set_by) REFERENCES identity.account (firm_id, id),
  -- Of two writers of the same next version one is kept: whoever judged a change against a
  -- value that is no longer in force cannot write it.
  CONSTRAINT setting_version UNIQUE NULLS NOT DISTINCT (firm_id, key, practice_id, version)
);
ALTER TABLE settings.setting ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON settings.setting FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
CREATE POLICY rcm_application_insert ON settings.setting FOR INSERT TO rcm_application WITH CHECK (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
CREATE POLICY rcm_emergency_select ON settings.setting FOR SELECT TO rcm_emergency USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
GRANT SELECT ON settings.setting TO rcm_application;
GRANT INSERT (firm_id, key, practice_id, value, version, replaced_version, weakens, reason) ON settings.setting TO rcm_application;
GRANT SELECT ON settings.setting TO rcm_emergency;

-- A change of a setting on the firm's trail. The value is not among what the event may say:
-- it can be a telephone number.
INSERT INTO audit.action (code, class, detail_keys)
VALUES ('setting.change', 'change', '{key,version,replaced_version,weakens}');
-- migrate:down
