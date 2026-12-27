import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import { Client } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { AnotherRunIsActive, migrate, MigrationsRefused, runLock } from './migrate.ts';
import { logins, owners } from './roles.ts';
import type { Table } from './tables.ts';

const server = startServer();
after(() => {
  server.stop();
});

interface Fixture {
  database: string;
  url: string;
  folder: string;
  write: (name: string, up: string, options?: { owner?: string; marker?: string }) => void;
  run: (options?: {
    attempts?: number;
    waitForRunMs?: number;
    onRetry?: () => void;
  }) => Promise<string[]>;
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
    // The folders of these tests hold files of their own and no scope, so no key is made.
    // The folder holds files of its own and none of the product's tables: no months to make.
    run: (options = {}) =>
      migrate({ url, folder, pauseMs: 50, scopeKey: false, monthsAhead: null, ...options }),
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

/** A second session of the superuser, ended with the test. */
async function connect(t: TestContext, database: string): Promise<Client> {
  const client = new Client({ connectionString: server.url(database) });
  await client.connect();
  t.after(() => client.end());
  return client;
}

// The time limit is the test of "and no more": without an end to the tries it never returns.
test(
  'migrations: a file that meets a held lock gives up after its limit and succeeds when repeated [NFR-RES-09]',
  { timeout: 60_000 },
  async (t) => {
    const { database, write, run } = fixture(t);
    write(first, 'CREATE TABLE platform.a (id integer);');
    await run();
    write(second, 'ALTER TABLE platform.a ADD COLUMN note text;');

    const holder = await connect(t, database);
    await holder.query('BEGIN; LOCK TABLE platform.a IN ACCESS SHARE MODE');

    const started = Date.now();
    let retries = 0;
    await assert.rejects(run({ onRetry: () => (retries += 1) }), { code: '55P03' });
    assert.equal(retries, 4, 'it tried five times and no more');
    const waited = Date.now() - started;
    assert.ok(waited > 9_500 && waited < 20_000, `five waits of 2 s, took ${String(waited)} ms`);

    const repeated = run({ onRetry: () => void holder.query('ROLLBACK') });
    assert.deepEqual(await repeated, [second]);
  },
);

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

test('migrations: a run waits for a long run longer than the login waits for a lock', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  const other = await connect(t, database);
  await other.query('SELECT pg_advisory_lock($1)', [runLock]);

  await assert.rejects(run({ waitForRunMs: 100 }), AnotherRunIsActive);
  assert.equal(server.sql(database, 'SELECT count(*) FROM platform.schema_migration'), '0');

  const started = Date.now();
  const waiting = run();
  await pause(4_000);
  await other.query('SELECT pg_advisory_unlock($1)', [runLock]);
  assert.deepEqual(await waiting, [first]);
  assert.ok(Date.now() - started >= 4_000, 'it ran after the other run had ended');
});

test('migrations: a connection that is ended stops the run with its error', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  const other = await connect(t, database);
  await other.query('SELECT pg_advisory_lock($1)', [runLock]);

  const stopped = assert.rejects(run(), { code: '57P01' });
  await pause(500);
  server.sql(
    database,
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'rcm_migration'",
  );
  await stopped;
});

const outside = { marker: '-- migrate:up transaction:false' };
const indexState = (database: string, name: string): string =>
  server.sql(
    database,
    `SELECT i.indisvalid::text || ' ' || pg_get_userbyid(c.relowner)
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = '${name}'`,
  );

test('migrations: an index is built online in a file that runs outside a transaction', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  write(second, 'CREATE INDEX CONCURRENTLY a_id ON platform.a (id);', outside);
  // The run gives its lock back at the end, which only the migration login may do: so
  // this also fails when the run is still an owner after such a file.
  assert.deepEqual(await run(), [first, second]);
  assert.equal(indexState(database, 'a_id'), 'true rcm_owner_tables');
});

test('migrations: an online build that was ended is removed and built again, never recorded half-built', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  await run();
  write(second, 'CREATE INDEX CONCURRENTLY a_id ON platform.a (id);', outside);

  // A build waits for every transaction that has written the table, and gives up.
  const writer = await connect(t, database);
  await writer.query('BEGIN; INSERT INTO platform.a VALUES (1)');
  await assert.rejects(run({ attempts: 1 }), { code: '55P03' });
  assert.equal(indexState(database, 'a_id'), 'false rcm_owner_tables', 'the leftover');
  assert.equal(server.sql(database, 'SELECT count(*) FROM platform.schema_migration'), '1');

  assert.deepEqual(await run({ onRetry: () => void writer.query('COMMIT') }), [second]);
  assert.equal(indexState(database, 'a_id'), 'true rcm_owner_tables');
});

test('migrations: an index that is whole and not recorded is recorded, not built twice', async (t) => {
  const { database, write, run } = fixture(t);
  write(first, 'CREATE TABLE platform.a (id integer);');
  await run();
  // As after a run that ended between the build and its record row.
  server.sql(database, 'SET ROLE rcm_owner_tables; CREATE INDEX a_id ON platform.a (id);');
  write(second, 'CREATE INDEX CONCURRENTLY a_id ON platform.a (id);', outside);
  assert.deepEqual(await run(), [second]);
  assert.equal(server.sql(database, 'SELECT count(*) FROM platform.schema_migration'), '2');
});

test('migrations: a database of its own is migrated by the roles it names, and by no other [LD-177]', async (t) => {
  const [migrationLogin] = logins;
  assert.ok(migrationLogin);
  const own = {
    owners: [{ name: 'other_owner' }],
    logins: [{ ...migrationLogin, name: 'other_migration' }],
  };
  const { folder, write, run } = fixture(t);
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(own.owners, own.logins));
  const asOwn = {
    url: server.url(database, 'other_migration'),
    folder,
    scopeKey: false,
    monthsAhead: null,
  };
  write(first, 'CREATE TABLE platform.a (id integer);', { owner: 'other_owner' });

  // The product does not know the owner, nor the other database that of the product.
  assert.deepEqual(await rulesRefused(run()), [`${first}: owner`]);
  assert.deepEqual(await migrate({ ...asOwn, ...own, tables: [] }), [first]);
  write(second, 'CREATE TABLE platform.b (id integer);');
  const refused = await migrate({ ...asOwn, ...own, tables: [] }).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  assert.ok(refused instanceof MigrationsRefused);
  assert.deepEqual(
    refused.findings.map(({ file, rule, reason }) => `${file}: ${rule}: ${reason}`),
    [`${second}: owner: start the file with "-- owner: <role>", one of other_owner`],
  );
  rmSync(join(folder, second));

  // Its tables are declared for its own roles.
  const declared: Table = {
    name: 'platform.a',
    owner: 'other_owner',
    kind: 'technical',
    shape: { by: 'platform', reason: 'a table of this test' },
    rights: { other_migration: ['SELECT'] },
    dataClass: 'C1',
    erase: { kept: 'a table of this test' },
    export: { not: 'a table of this test' },
    text: {},
  };
  assert.deepEqual(await migrate({ ...asOwn, ...own, tables: [declared] }), []);
  await assert.rejects(migrate({ ...asOwn, owners: own.owners, tables: [declared] }), {
    message: 'tables.ts:\n  platform.a: other_migration is not a login of roles.ts',
  });
  await assert.rejects(migrate({ ...asOwn, logins: own.logins, tables: [declared] }), {
    message: 'tables.ts:\n  platform.a: other_owner is not an owner of roles.ts',
  });
});
