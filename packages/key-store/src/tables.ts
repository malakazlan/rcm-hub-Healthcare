import { resolve } from 'node:path';
import type { Table } from '@rcm/schema';

/** The folder of the migration files of the database of the keys. */
export const keyMigrations = resolve(import.meta.dirname, '../migrations');

/** What `migrate` applied here: the bootstrap file makes it, as it does for the product. */
export const migrationRecord: Table = {
  name: 'platform.schema_migration',
  kind: 'technical',
  shape: { by: 'platform', reason: 'the record of applied migrations; no firm has a row in it' },
  rights: { rcm_keys_migration: ['SELECT', 'INSERT'] },
  writableColumns: 'all',
  dataClass: 'C1',
  erase: { kept: 'it holds file names and hashes, nothing of a customer' },
  export: { not: 'nothing of a firm is in it' },
  text: { name: 'code', sha256: 'code' },
};

/** The triggers of a table, as PostgreSQL prints them, with the function that judges a change. */
const triggersOf = (table: string, changes: string): Record<string, string> => ({
  [`${table}_begins`]: `CREATE TRIGGER ${table}_begins BEFORE INSERT ON keys.${table} FOR EACH ROW EXECUTE FUNCTION keys.key_begins()`,
  [`${table}_changes`]: `CREATE TRIGGER ${table}_changes BEFORE UPDATE ON keys.${table} FOR EACH ROW EXECUTE FUNCTION keys.${changes}()`,
  [`${table}_stays`]: `CREATE TRIGGER ${table}_stays BEFORE DELETE OR TRUNCATE ON keys.${table} FOR EACH STATEMENT EXECUTE FUNCTION keys.key_stays()`,
});

/**
 * No scope is open in this database: who may ask for which key is judged before it is asked.
 * A row is added whole; of a row that is there only the named columns are changed, and the
 * triggers of the table say in which ways.
 */
const ofKeys = {
  kind: 'versioned',
  rights: { rcm_key_service: ['SELECT', 'INSERT', 'UPDATE'] },
  writableColumns: 'all',
  // Identifiers of firms as plain values. What protects a row is that its key is wrapped.
  dataClass: 'C2',
  erase: { kept: 'a key is destroyed in its row, and the row stays to say when' },
  export: { not: 'no key leaves the store' },
} satisfies Partial<Table>;

const reason = 'the database of the keys has no firm of its own: a firm is a plain value in it';

export const keyTables: Table[] = [
  {
    ...ofKeys,
    name: 'keys.wrapping_key',
    shape: { by: 'platform', reason },
    triggers: {
      ...triggersOf('wrapping_key', 'key_changes'),
      wrapping_key_of_one_firm:
        "CREATE TRIGGER wrapping_key_of_one_firm BEFORE INSERT ON keys.wrapping_key FOR EACH ROW WHEN (((new.kind = 'practice'::text) AND (new.version > 1))) EXECUTE FUNCTION keys.key_of_one_firm()",
    },
    updatableColumns: ['wrapped', 'wrapped_by_version', 'state'],
    text: { kind: 'code', wrapped: 'secret', state: 'code' },
  },
  {
    ...ofKeys,
    name: 'keys.leaf_key',
    shape: { by: 'platform', reason },
    triggers: triggersOf('leaf_key', 'key_changes'),
    updatableColumns: ['wrapped', 'wrapped_by_version', 'state'],
    text: { kind: 'code', wrapped: 'secret', state: 'code' },
  },
  {
    ...ofKeys,
    name: 'keys.object_key',
    shape: { by: 'platform', reason },
    triggers: triggersOf('object_key', 'object_key_changes'),
    updatableColumns: ['wrapped_key', 'wrapped_by', 'practice', 'wrapping_key_version', 'state'],
    text: { wrapped_key: 'secret', wrapped_by: 'code', state: 'code' },
  },
];
