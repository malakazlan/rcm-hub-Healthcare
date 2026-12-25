import { render } from '../generate.ts';
import type { Table } from '../tables.ts';

const base = {
  dataClass: 'C3',
  erase: { with: 'firm' },
  export: true,
  text: { note: 'firm', made_by: 'code' },
} as const;

/** What a role may state in a row; `id` and `made_by` are the database's. */
const stated = ['firm_id', 'practice_id', 'account_id', 'note'];

/** One table of each shape, and of the kinds whose rights differ. They exist in tests only. */
export const samples: Table[] = [
  {
    ...base,
    name: 'sample.claim_event',
    kind: 'fact',
    shape: { by: 'practice' },
    // Not in the order of their names: the generator sorts the roles.
    rights: { rcm_emergency: ['SELECT'], rcm_application: ['SELECT', 'INSERT'] },
    writableColumns: stated,
  },
  {
    ...base,
    name: 'sample.work_item',
    kind: 'editable',
    shape: { by: 'practice' },
    rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
    writableColumns: ['firm_id', 'practice_id', 'note'],
  },
  {
    ...base,
    name: 'sample.claim_state',
    kind: 'derived',
    shape: { by: 'practice' },
    rights: { rcm_application: ['SELECT'] },
  },
  {
    ...base,
    name: 'sample.firm_setting',
    kind: 'versioned',
    shape: { by: 'firm', permission: 'settings.manage' },
    rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
    writableColumns: stated,
  },
  {
    ...base,
    name: 'sample.preference',
    kind: 'editable',
    shape: { by: 'account', column: 'account_id' },
    rights: { rcm_application: ['SELECT', 'UPDATE'] },
    writableColumns: ['account_id', 'note'],
  },
  {
    ...base,
    name: 'sample.signing_key',
    kind: 'technical',
    shape: { by: 'none' },
    rights: {},
    erase: { kept: 'it is the key of the server, not a row of a firm' },
    export: { not: 'a secret of the server' },
    text: { note: 'secret', made_by: 'code' },
  },
];

export const sampleColumns = `
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  firm_id uuid NOT NULL,
  practice_id uuid,
  account_id uuid,
  note text,
  made_by text NOT NULL DEFAULT session_user`;

/**
 * The sample tables with what the generator gives for each, and stand-ins for the scope
 * readers of slice 4: here a session states its scope in plain settings, which the real
 * ones never allow. Everything is made by the owner of tables, as a migration makes it.
 */
export const sampleSql = `
SET ROLE rcm_owner_tables;
CREATE FUNCTION platform.scope_firm() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('test.firm', true), '')::uuid $$;
CREATE FUNCTION platform.scope_account() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('test.account', true), '')::uuid $$;
CREATE FUNCTION platform.scope_all() RETURNS boolean LANGUAGE sql STABLE
  AS $$ SELECT coalesce(current_setting('test.whole_firm', true), '') = 'on' $$;
CREATE FUNCTION platform.scope_practices() RETURNS uuid[] LANGUAGE sql STABLE
  AS $$ SELECT string_to_array(nullif(current_setting('test.practices', true), ''), ',')::uuid[] $$;
CREATE FUNCTION platform.scope_has(text) RETURNS boolean LANGUAGE sql STABLE
  AS $$ SELECT $1 = ANY (string_to_array(coalesce(current_setting('test.permissions', true), ''), ',')) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA platform TO rcm_application, rcm_emergency;
GRANT USAGE ON SCHEMA platform TO rcm_application, rcm_emergency;

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application, rcm_emergency;
${samples.map((table) => `CREATE TABLE ${table.name} (${sampleColumns});\n${render(table)}`).join('\n')}
RESET ROLE;
`;
