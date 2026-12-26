import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { removeContainer, startServer } from './index.ts';

const server = startServer();
after(() => {
  server.stop();
});

const cli = process.env.CONTAINER_CLI ?? 'docker';
const docker = (...args: string[]): string =>
  spawnSync(cli, args, { encoding: 'utf8' }).stdout.trim();
const isThere = (container: string): boolean =>
  docker('ps', '--all', '--quiet', '--filter', `name=^${container}$`) !== '';

/** A process of its own that starts a server and ends without stopping it. */
function leave(how: string): { container: string; status: number | null; stderr: string } {
  const folder = mkdtempSync(join(tmpdir(), 'test-db-'));
  const nameFile = join(folder, 'container');
  try {
    const script = join(import.meta.dirname, 'test-support/leave.ts');
    const { status, stderr } = spawnSync(process.execPath, [script, how, nameFile], {
      encoding: 'utf8',
    });
    return {
      container: existsSync(nameFile) ? readFileSync(nameFile, 'utf8') : '',
      status,
      stderr,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('db: a started server is PostgreSQL 18 and listens on the local address only', () => {
  const database = server.createDatabase();
  assert.match(server.sql(database, 'SELECT version()'), /^PostgreSQL 18\./);
  assert.match(server.url(database), /^postgres:\/\/postgres@127\.0\.0\.1:\d+\//);
  // What the runtime says it published, not what our own address says.
  assert.match(docker('port', server.container, '5432'), /^127\.0\.0\.1:\d+$/);
  assert.match(docker('port', server.container, '6432'), /^127\.0\.0\.1:\d+$/);
});

test('db: a process that ends without stopping its server leaves no container', () => {
  for (const how of ['exit', 'signal']) {
    const { container, status } = leave(how);
    assert.match(container, /^rcm-test-[0-9a-f]{12}$/, how);
    assert.equal(status, how === 'exit' ? 0 : 1, how);
    assert.equal(isThere(container), false, `after "${how}" the container is still there`);
  }
});

test('db: a server ends itself after a time, for the process that was ended by force', () => {
  const command = docker(
    'inspect',
    '--format',
    '{{json .Config.Entrypoint}} {{json .Config.Cmd}}',
    server.container,
  );
  assert.match(command, /^\["timeout"\] \["900","docker-entrypoint\.sh","postgres",/);
});

test('db: each database is empty and apart from the others', () => {
  const first = server.createDatabase();
  const second = server.createDatabase();
  server.sql(first, 'CREATE TABLE public.only_here ()');
  const tables = "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'";
  assert.equal(server.sql(first, tables), '1');
  assert.equal(server.sql(second, tables), '0');
});

test('db: without a container runtime the test fails with the line that says what to start', () => {
  const whatToDo = /start Docker \(or set CONTAINER_CLI\), then run the test again/;
  assert.throws(() => startServer({ cli: 'no-such-container-program' }), whatToDo);
  // A program that is there and starts nothing, as Docker does while it is not running.
  assert.throws(() => startServer({ cli: process.execPath }), whatToDo);

  // It fails: a process of its own shows that it neither passes nor ends quietly.
  const { status, stderr } = leave('no-runtime');
  assert.notEqual(status, 0);
  assert.match(stderr, whatToDo);
});

test('db: only a container with a name of this run is stopped', () => {
  assert.throws(() => {
    removeContainer('docker', 'a-container-of-someone-else');
  }, /was not started by this run/);
});

test('db: after stop the container is gone', () => {
  const other = startServer();
  const database = other.createDatabase();
  other.stop();
  assert.throws(() => other.sql(database, 'SELECT 1'));
});

test('db: a script runs as a role, goes on after a refusal, and says what each statement did', () => {
  const database = server.createDatabase();
  server.sql(
    database,
    `CREATE ROLE reader LOGIN; CREATE TABLE open (n integer); CREATE TABLE closed (n integer);
     INSERT INTO open VALUES (1), (2); GRANT SELECT ON open TO reader;`,
  );
  assert.equal(
    server.script(
      database,
      'reader',
      `SELECT current_user;
       SELECT n FROM closed;
       \\echo :SQLSTATE
       SELECT n FROM open;
       \\echo :SQLSTATE :ROW_COUNT`,
    ),
    'reader\n42501\n1\n2\n00000 2',
  );
  // A role that cannot log in is an error of the script, not an empty answer.
  assert.throws(() => server.script(database, 'nobody_at_all', 'SELECT 1;'), /nobody_at_all/);
});
