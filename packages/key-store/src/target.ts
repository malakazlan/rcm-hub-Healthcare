import { resolve } from 'node:path';
import { logins, owners, type Target } from '@rcm/schema';
import { keyFunctions } from './functions.ts';
import { keyLogins, keyOwners } from './roles.ts';
import { keyMigrations, keyTables, migrationRecord } from './tables.ts';

/**
 * The database of the keys, as the database command makes, migrates and checks it. It
 * stands on the server of the product, whose roles are its neighbours.
 */
export const keyTarget: Target = {
  command: 'keys',
  database: 'rcm_keys',
  owners: keyOwners,
  logins: keyLogins,
  neighbours: [...owners, ...logins].map(({ name }) => name),
  tables: [migrationRecord, ...keyTables],
  functions: keyFunctions,
  folder: keyMigrations,
  bootstrapFile: resolve(import.meta.dirname, '../bootstrap.sql'),
  sources: 'packages/key-store/src',
  migrationLogin: 'rcm_keys_migration',
  addresses: {
    superuser: 'RCM_KEYS_DATABASE_SUPERUSER_URL',
    migration: 'RCM_KEYS_DATABASE_MIGRATION_URL',
  },
  months: null,
  scopeKey: false,
  createDatabase: true,
};
