import { resolve } from 'node:path';
import type { Table } from '@rcm/schema';

/** The folder of the migration files of the database of the keys. */
export const keyMigrations = resolve(import.meta.dirname, '../migrations');

/**
 * A table of keys. A row is added whole; of a row that is there only these columns are
 * changed, and the triggers of the table say in which ways.
 */
export interface KeyTable extends Table {
  updatableColumns: string[];
}

/** No scope is open in this database: who may ask for which key is judged before it is asked. */
const ofKeys = {
  kind: 'versioned',
  rights: { rcm_key_service: ['SELECT', 'INSERT'] },
  writableColumns: 'all',
  // Identifiers of firms as plain values. What protects a row is that its key is wrapped.
  dataClass: 'C2',
  erase: { kept: 'a key is destroyed in its row, and the row stays to say when' },
  export: { not: 'no key leaves the store' },
} satisfies Partial<Table>;

const reason = 'the database of the keys has no firm of its own: a firm is a plain value in it';

export const keyTables: KeyTable[] = [
  {
    ...ofKeys,
    name: 'keys.wrapping_key',
    shape: { by: 'platform', reason },
    updatableColumns: ['wrapped', 'wrapped_by_version', 'state'],
    text: { kind: 'code', wrapped: 'secret', state: 'code' },
  },
  {
    ...ofKeys,
    name: 'keys.leaf_key',
    shape: { by: 'platform', reason },
    updatableColumns: ['wrapped', 'wrapped_by_version', 'state'],
    text: { kind: 'code', wrapped: 'secret', state: 'code' },
  },
  {
    ...ofKeys,
    name: 'keys.object_key',
    shape: { by: 'platform', reason },
    updatableColumns: ['wrapped_key', 'wrapped_by', 'practice', 'wrapping_key_version', 'state'],
    text: { wrapped_key: 'secret', wrapped_by: 'code', state: 'code' },
  },
];
