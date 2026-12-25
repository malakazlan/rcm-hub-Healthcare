import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences, functionBodies } from './check-catalogue.ts';
import { bodiesFile, readFunctions } from './functions.ts';
import { migrate } from './migrate.ts';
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

/** A database with the bootstrap file and every migration applied. */
async function migrated(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  // No months are made here, or the committed schema would change with the calendar.
  await migrate({
    url: server.url(database, 'rcm_migration'),
    folder: migrations,
    monthsAhead: null,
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
  // Read again here: a run that writes has just written the definitions.
  assert.deepEqual(
    await catalogueDifferences(server.url(await migrated()), undefined, undefined, readFunctions()),
    [],
  );
});

test('migrations: a file that is on main is unchanged on the branch [ADR-041]', () => {
  const git = (...args: string[]): string | null => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
    } catch {
      return null;
    }
  };
  assert.notEqual(
    git('rev-parse', '--verify', '--quiet', 'origin/main'),
    null,
    'origin/main is not known here: fetch it, so that the files can be compared with it',
  );
  // The list is main's, so a file that was removed here is found as well as a changed one.
  const folder = 'packages/schema/migrations';
  const onMain = git('ls-tree', '-r', '--name-only', 'origin/main', '--', folder) ?? '';
  for (const path of onMain.split('\n').filter((file) => file.endsWith('.sql'))) {
    assert.equal(
      existsSync(join(root, path)) ? git('hash-object', '--', path) : 'removed',
      git('rev-parse', `origin/main:${path}`),
      `${path} is on main and may have run: restore it and write a new migration`,
    );
  }
});
