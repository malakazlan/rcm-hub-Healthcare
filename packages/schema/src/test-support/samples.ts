import { render } from '../generate.ts';
import type { ActionRow } from '../release-rows.ts';
import type { Table } from '../tables.ts';

/** The actions that the migrations ship: every list of the product holds them. */
export const shippedActions: ActionRow[] = [
  {
    code: 'session.ended_at_limit',
    class: 'other',
    detailKeys: ['cause'],
    retired: false,
  },
  { code: 'session.sign_in_failed', class: 'other', detailKeys: [], retired: false },
  {
    code: 'session.signed_in',
    class: 'other',
    detailKeys: ['ended_session'],
    retired: false,
  },
  {
    code: 'setting.change',
    class: 'change',
    detailKeys: ['key', 'version', 'replaced_version', 'weakens'],
    retired: false,
  },
];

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
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  account_id uuid,
  note text,
  made_by text NOT NULL DEFAULT session_user`;

/**
 * The sample tables with what the generator gives for each, made by the owner of tables
 * as a migration makes them. The database has the migrations of the product already: the
 * policies call its scope readers.
 */
export const sampleSql = `
SET ROLE rcm_owner_tables;
CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application, rcm_emergency;
${samples.map((table) => `CREATE TABLE ${table.name} (${sampleColumns});\n${render(table)}`).join('\n')}
RESET ROLE;
`;

/** The firms the sample rows of a test belong to: a row of a firm needs its firm. */
export const firmsSql = (...firms: string[]): string =>
  `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES ${firms
    .map((firm) => `('${firm}', 'active', false, 'America/New_York')`)
    .join(', ')};`;

/** The same rows for a database of a release whose firms had no time zone yet. */
export const beforeTimeZones = (sql: string): string =>
  sql.replaceAll(', time_zone)', ')').replaceAll(`, 'America/New_York')`, ')');
