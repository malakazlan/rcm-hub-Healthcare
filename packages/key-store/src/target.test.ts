import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import {
  functionBodies,
  logins,
  neighbours,
  owners,
  productTarget,
  renderBootstrap,
} from '@rcm/schema';
import { startServer } from '@rcm/test-db';
import { bodiesFile } from './functions.ts';
import { keyLogins, keyOwners, keyTarget } from './index.ts';
import { keyDatabase } from './test-support/keys.ts';

/** With `--write` this file writes the definitions that it otherwise compares. */
const writes = process.argv.includes('--write');

const server = startServer();
after(() => {
  server.stop();
});

const namesOf = (...roles: { name: string }[]): string[] => roles.map(({ name }) => name);

test('key target: each database knows the roles of the other, all of them and no more [SR-P4-044]', () => {
  assert.deepEqual([...neighbours].sort(), namesOf(...keyOwners, ...keyLogins).sort());
  assert.deepEqual(productTarget.neighbours, neighbours);
  assert.deepEqual(keyTarget.neighbours, namesOf(...owners, ...logins));
  assert.deepEqual(keyTarget.neighbours, [
    'rcm_owner_tables',
    'rcm_owner_scope',
    'rcm_owner_audit',
    'rcm_owner_queue',
    'rcm_owner_files',
    'rcm_owner_session',
    'rcm_owner_access',
    'rcm_owner_notice',
    'rcm_owner_short',
    'rcm_migration',
    'rcm_application',
    'rcm_resolve',
    'rcm_sign_in',
    'rcm_emergency',
    'rcm_queue',
    'rcm_job_interactive',
    'rcm_job_normal',
    'rcm_job_bulk',
  ]);
  assert.deepEqual([keyTarget.owners, keyTarget.logins], [keyOwners, keyLogins]);
  assert.deepEqual([productTarget.database, keyTarget.database], ['rcm', 'rcm_keys']);
  // No table of the keys grows by month, and none is held to a scope.
  assert.deepEqual([keyTarget.months, keyTarget.scopeKey], [null, false]);
  // What the service and a release may hold together of the server's connections.
  assert.equal(
    keyLogins.reduce((sum, { connections }) => sum + connections, 0),
    22,
  );
});

test('key target: bootstrap.sql is what roles.ts gives, and says where it is from', () => {
  const file = readFileSync(resolve(import.meta.dirname, '../bootstrap.sql'), 'utf8');
  assert.equal(
    file,
    renderBootstrap(keyOwners, keyLogins, 'packages/key-store/src'),
    'run `node packages/key-store/src/write-bootstrap.ts` and commit the result',
  );
  assert.deepEqual(file.split('\n').slice(0, 2), [
    '-- Generated from packages/key-store/src/roles.ts. Do not edit:',
    '-- change that file and run `node packages/key-store/src/write-bootstrap.ts`.',
  ]);
});

test('key target: the definitions of the functions are the committed function-bodies.json [LD-178]', async () => {
  const database = await keyDatabase(server);
  const bodies = `${JSON.stringify(await functionBodies(server.url(database)), null, 2)}\n`;
  if (writes) writeFileSync(bodiesFile, bodies);
  assert.equal(
    readFileSync(bodiesFile, 'utf8'),
    bodies,
    'a migration made or changed a function: run `node packages/key-store/src/target.test.ts --write`, read the difference, and commit it',
  );
  assert.deepEqual(Object.keys(JSON.parse(bodies) as object), [
    'keys.key_begins()',
    'keys.key_changes()',
    'keys.key_of_one_firm()',
    'keys.key_stays()',
    'keys.object_key_changes()',
  ]);
});
