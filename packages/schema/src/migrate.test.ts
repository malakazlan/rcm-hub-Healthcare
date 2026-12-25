import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { startServer } from '@rcm/test-db';
import { Client } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrate, MigrationsRefused } from './migrate.ts';
import { logins, owners } from './roles.ts';

const server = startServer();
after(() => {
  server.stop();
});

interface Fixture {
  database: string;
  url: string;
  folder: string;
  write: (name: string, up: string, options?: { owner?: string; marker?: string }) => void;
  run: (options?: { attempts?: number; onRetry?: () => void }) => Promise<string[]>;
}

/** A bootstrapped database and an empty folder of migrations, both removed with the test. */
function fixture(t: TestContext): Fixture {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const url = server.url(database, 'rcm_migration');
  return {
    database,
    url,
    folder,
    write: (name, up, { owner = 'rcm_owner_tables', marker = '-- migrate:up' } = {}) => {
      writeFileSync(join(folder, name), `-- owner: ${owner}\n${marker}\n${up}\n-- migrate:down\n`);
    },
    run: (options = {}) => migrate({ url, folder, pauseMs: 50, ...options }),
  };
}

const first = '20270101000000_first.sql';
const second = '20270102000000_second.sql';
const third = '20270103000000_third.sql';

const rulesRefused = async (run: Promise<unknown>): Promise<string[]> => {
  const error = await run.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  assert.ok(error instanceof MigrationsRefused, `expected a refusal, got ${String(error)}`);
  return error.findings.map(({ file, rule }) => `${file}: ${rule}`);
};

test('migrations: files are applied once, in order, and recorded with their hash', async (t) => {
  const { database, write, run } = fixture(t);
  write(second, 'CREATE TABLE platform.b (id integer REFERENCES platform.a);');
  write(first, 'CREATE TABLE platform.a (id integer PRIMARY KEY);');

  assert.deepEqual(await run(), [first, second]);
  assert.deepEqual(await run(), []);
  write(third, "COMMENT ON TABLE platform.a IS 'the first';");
  assert.deepEqual(await run(), [third]);

  const recorded = server.sql(
    database,
    "SELECT name || ' ' || length(sha256) FROM platform.schema_migration ORDER BY name",
  );
  assert.deepEqual(recorded.split('\n'), [`${first} 64`, `${second} 64`, `${third} 64`]);
});

test('migrations: a changed file that was already applied is refused, by its recorded hash [ADR-041]', async (t) => {
  const { database, folder, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'CREATE TABLE platform.b (id integer);');
  await run();

  write(first, 'CREATE TABLE platform.a (id bigint);');
  write(third, 'CREATE TABLE platform.c (id integer);');
  assert.deepEqual(await rulesRefused(run()), [`${first}: changed`]);
  assert.equal(server.sql(database, "SELECT to_regclass('platform.c') IS NULL"), 't');

  rmSync(join(folder, first));
  assert.deepEqual(await rulesRefused(run()), [`${first}: missing`]);

  write(first, 'CREATE TABLE platform.a (id integer);');
  write('20270101120000_late.sql', 'CREATE TABLE platform.late (id integer);');
  assert.deepEqual(await rulesRefused(run()), ['20270101120000_late.sql: out-of-order']);
});

test('migrations: a file runs as its named owner; an owner off the list is refused [ADR-041]', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  await run();
  const ownerOf =
    "SELECT tableowner FROM pg_tables WHERE schemaname = 'platform' AND tablename = 'a'";
  assert.equal(server.sql(database, ownerOf), 'rcm_owner_tables');

  write(second, 'CREATE TABLE platform.b (id integer);', { owner: 'rcm_application' });
  assert.deepEqual(await rulesRefused(run()), [`${second}: owner`]);
  write(second, 'CREATE TABLE platform.b (id integer);', { owner: 'postgres' });
  assert.deepEqual(await rulesRefused(run()), [`${second}: owner`]);
});

test('migrations: a refused statement stops the run before anything is applied', async (t) => {
  const { database, folder, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'DROP TABLE platform.a;');
  assert.deepEqual(await rulesRefused(run()), [`${second}: removal`]);
  assert.equal(server.sql(database, 'SELECT count(*) FROM platform.schema_migration'), '0');

  writeFileSync(
    join(folder, 'exceptions.json'),
    JSON.stringify([{ file: second, rule: 'removal', reason: 'the table was never used' }]),
  );
  assert.deepEqual(await run(), [first, second]);
});

test('migrations: a failing file stops the run and leaves the files before it applied', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'CREATE TABLE platform.b (id integer); CREATE TABLE platform.a (id integer);');
  write(third, 'CREATE TABLE platform.c (id integer);');

  await assert.rejects(run(), { code: '42P07' });
  const tables =
    "SELECT string_agg(tablename, ',' ORDER BY tablename) FROM pg_tables WHERE schemaname = 'platform'";
  assert.equal(
    server.sql(database, tables),
    'a,schema_migration',
    'the failed file left nothing behind',
  );
  assert.equal(server.sql(database, 'SELECT name FROM platform.schema_migration'), first);
});

test('migrations: a file that meets a held lock gives up after its limit and succeeds when repeated [NFR-RES-09]', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  await run();
  write(second, 'ALTER TABLE platform.a ADD COLUMN note text;');

  const holder = new Client({ connectionString: server.url(database) });
  await holder.connect();
  t.after(() => holder.end());
  await holder.query('BEGIN; LOCK TABLE platform.a IN ACCESS SHARE MODE');

  const started = Date.now();
  let retries = 0;
  await assert.rejects(run({ attempts: 2, onRetry: () => (retries += 1) }), { code: '55P03' });
  assert.equal(retries, 1, 'it tried twice and no more');
  const waited = Date.now() - started;
  assert.ok(waited > 3_500 && waited < 8_000, `two waits of 2 s, took ${String(waited)} ms`);

  const repeated = run({ onRetry: () => void holder.query('ROLLBACK') });
  assert.deepEqual(await repeated, [second]);
});

test('migrations: a second run waits for the first and then finds nothing to do', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'CREATE TABLE platform.b (id integer);');

  // Two, because the migration login may hold two connections and no more.
  const runs = await Promise.all([run(), run()]);
  assert.deepEqual(runs.flat().sort(), [first, second]);
  assert.equal(runs.filter((applied) => applied.length > 0).length, 1, 'one run did all the work');
  assert.equal(server.sql(database, 'SELECT count(*) FROM platform.schema_migration'), '2');
});

test('migrations: an index is built online in a file that runs outside a transaction', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'CREATE INDEX CONCURRENTLY a_id ON platform.a (id);', {
    marker: '-- migrate:up transaction:false',
  });
  assert.deepEqual(await run(), [first, second]);
  const index =
    "SELECT indexdef LIKE '%(id)' AND tableowner = 'rcm_owner_tables' FROM pg_indexes JOIN pg_tables USING (schemaname, tablename) WHERE indexname = 'a_id'";
  assert.equal(server.sql(database, index), 't');
});
