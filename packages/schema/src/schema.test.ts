import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences, functionBodies } from './check-catalogue.ts';
import { bodiesFile, readFunctions } from './functions.ts';
import { migrate } from './migrate.ts';
import { changedSinceMain, otherThanOnMain } from './test-support/migrations-on-main.ts';
import { logins, owners } from './roles.ts';

const packageFolder = resolve(import.meta.dirname, '..');
const root = resolve(packageFolder, '../..');
const migrations = join(packageFolder, 'migrations');
const schemaFile = join(packageFolder, 'schema.sql');
/** `pnpm schema` runs this file with `--write`: it then writes the file it otherwise compares. */
const writes = process.argv.includes('--write');

const server = startServer();
after(() => {
  server.stop();
});

/** Without what differs from run to run: the key of the dump and the versions of the tools. */
const comparable = (dump: string): string =>
  dump
    .replaceAll('\r\n', '\n')
    .replaceAll(/^(?:\\(?:un)?restrict .*|-- Dumped (?:from|by) .*)\n/gm, '');

test('schema: bootstrap.sql is what roles.ts gives', () => {
  assert.equal(
    readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'),
    renderBootstrap(owners, logins),
    'run `node packages/schema/src/write-bootstrap.ts` and commit the result',
  );
});

/**
 * A database with the bootstrap file and every migration applied. Without the months of
 * the monthly tables, unless asked: the committed schema must not change with the calendar.
 */
async function migrated(withMonths = false): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  await migrate({
    url: server.url(database, 'rcm_migration'),
    folder: migrations,
    ...(withMonths ? {} : { monthsAhead: null }),
  });
  return database;
}

test('schema: from nothing it equals the committed schema.sql [ADR-041]', async () => {
  const schema = comparable(server.dumpSchema(await migrated()));

  if (writes) writeFileSync(schemaFile, schema);
  assert.equal(
    readFileSync(schemaFile, 'utf8'),
    schema,
    'the migrations give another schema: run `pnpm schema`, read the difference, and commit it',
  );
});

test('schema: the definitions of the functions are the committed function-bodies.json [ADR-041]', async () => {
  const bodies = `${JSON.stringify(await functionBodies(server.url(await migrated())), null, 2)}\n`;

  if (writes) writeFileSync(bodiesFile, bodies);
  assert.equal(
    existsSync(bodiesFile) ? readFileSync(bodiesFile, 'utf8') : '',
    bodies,
    'a migration made or changed a function: run `pnpm schema`, read the difference, and commit it',
  );
});

test('catalogue: what the migrations give is what tables.ts declares [ADR-041]', async () => {
  // Read again here: a run that writes has just written the definitions. As a run of the
  // product leaves it: with the months of the monthly tables.
  assert.deepEqual(
    await catalogueDifferences(
      server.url(await migrated(true)),
      undefined,
      undefined,
      readFunctions(),
    ),
    [],
  );
  // And a database whose months were not made is told so.
  assert.deepEqual(
    await catalogueDifferences(server.url(await migrated()), undefined, undefined, readFunctions()),
    [
      'audit.event: the current month has no table',
      'audit.event_record: the current month has no table',
    ],
  );
});

test('migrations: a file that is on main is unchanged on the branch [ADR-041]', () => {
  assert.deepEqual(
    changedSinceMain(root),
    [],
    'on main, and may have run: restore each and write a new migration',
  );
});

test('migrations: a file has the content that main has under its name [ADR-041]', () => {
  assert.deepEqual(
    otherThanOnMain(root),
    [],
    'main has another file of this name: take it, and give the one of the branch a new name',
  );
});
