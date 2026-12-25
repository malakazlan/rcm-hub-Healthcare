import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { image } from './image.ts';

export interface Server {
  /** Makes an empty database and returns its name. */
  createDatabase: () => string;
  /** The address of a database for a role. Login needs no password: see `startServer`. */
  url: (database: string, role?: string) => string;
  /** Runs SQL as the superuser and returns what it printed, one row a line. */
  sql: (database: string, text: string) => string;
  /** The schema of a database as `pg_dump` writes it, owners and rights included. */
  dumpSchema: (database: string) => string;
  stop: () => void;
}

const superuser = 'postgres';
const secondsToWait = 60;
/** The containers this process started, with the program that started each. Nothing else is ever stopped. */
const started = new Map<string, string>();

process.once('exit', () => {
  for (const [name, cli] of started) removeContainer(cli, name);
});
// A stop signal ends the process without the exit event unless something asks for it.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => process.exit(1));
}

/**
 * Starts a PostgreSQL that lives in memory and is published on a free port of the local
 * address only. Login is `trust` for that reason alone: the server is empty, is reachable
 * from this computer only, and is removed with the test run, so no password exists.
 */
export function startServer({ cli = process.env.CONTAINER_CLI ?? 'docker' } = {}): Server {
  const name = `rcm-test-${randomBytes(6).toString('hex')}`;
  run(cli, [
    'run',
    '--detach',
    '--rm',
    `--name=${name}`,
    '--env=POSTGRES_HOST_AUTH_METHOD=trust',
    '--tmpfs=/var/lib/postgresql',
    '--publish=127.0.0.1::5432',
    image,
    // Nothing here outlives the run, so nothing needs to reach a disk.
    ...['fsync', 'synchronous_commit', 'full_page_writes'].flatMap((name) => ['-c', `${name}=off`]),
  ]);
  started.set(name, cli);

  const inContainer = (args: string[], input?: string): string =>
    run(cli, ['exec', '--interactive', name, ...args], input);
  const psql = (database: string, text: string): string =>
    inContainer(
      [
        'psql',
        '--username',
        superuser,
        '--host=127.0.0.1',
        '--dbname',
        database,
        '--no-psqlrc',
      ].concat(['--quiet', '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1']),
      text,
    ).trim();

  waitUntilReady(() => inContainer(['pg_isready', '--host=127.0.0.1', '--quiet']), name);
  const port = /:(\d+)\s*$/m.exec(run(cli, ['port', name, '5432']))?.[1];
  if (port === undefined) throw new Error(`${name} published no port`);

  let databases = 0;
  return {
    createDatabase: () => {
      databases += 1;
      const database = `test_${String(databases)}`;
      psql(superuser, `CREATE DATABASE ${database}`);
      return database;
    },
    url: (database, role = superuser) => `postgres://${role}@127.0.0.1:${port}/${database}`,
    sql: psql,
    dumpSchema: (database) =>
      inContainer([
        'pg_dump',
        '--username',
        superuser,
        '--host=127.0.0.1',
        '--schema-only',
        database,
      ]),
    stop: () => {
      removeContainer(cli, name);
    },
  };
}

/** Removes a container that this process started, and refuses any other. */
export function removeContainer(cli: string, name: string): void {
  if (!started.has(name)) throw new Error(`${name} was not started by this run`);
  started.delete(name);
  run(cli, ['rm', '--force', '--volumes', name]);
}

function waitUntilReady(probe: () => unknown, name: string): void {
  const deadline = Date.now() + secondsToWait * 1000;
  for (;;) {
    try {
      probe();
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw new Error(`${name} did not accept connections in ${String(secondsToWait)} s`, {
          cause: error,
        });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

function run(cli: string, args: string[], input?: string): string {
  const { status, stdout, stderr, error } = spawnSync(cli, args, {
    encoding: 'utf8',
    input,
    maxBuffer: 1024 ** 3,
  });
  if (error) {
    throw new Error(
      `this test needs a database in a container: start Docker (or set CONTAINER_CLI), then run the test again`,
      { cause: error },
    );
  }
  if (status !== 0) throw new Error(`${cli} ${args[0] ?? ''} failed: ${stderr.trim()}`);
  return stdout;
}
