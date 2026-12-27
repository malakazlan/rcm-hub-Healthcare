import { spawnSync } from 'node:child_process';
import { secondsToLive } from './deployed.ts';
import { image } from './image.ts';
import { fetchPackage, poolerPackages, poolerPlace, poolerVersion } from './pooler.ts';
import { forget, made, wasCutOff, type Made } from './removal.ts';

export {
  containers,
  databaseOptions,
  inside,
  poolerOptions,
  until,
  type Containers,
  type Ended,
} from './deployed.ts';
export { stackSuite, type Project, type StackSuite } from './stack-project.ts';
export { pins } from './pins.ts';
export { poolerPlace } from './pooler.ts';
export {
  committedCopy,
  publish,
  startRegistry,
  type CommittedCopy,
  type Registry,
} from './publishing.ts';

/** A pooler in front of a test server. */
export interface Pooler {
  /** The address of a database for a role, through the pooler. */
  url: (database: string, role: string) => string;
  /** What the pooler has logged so far. */
  log: () => string;
}

export interface Server {
  /** The name of its container. */
  container: string;
  /** Makes an empty database and returns its name. */
  createDatabase: () => string;
  /** The address of a database for a role. Login needs no password: see `startServer`. */
  url: (database: string, role?: string) => string;
  /** Runs SQL as the superuser and returns what it printed, one row a line. */
  sql: (database: string, text: string) => string;
  /**
   * Runs a script as a role and returns what it printed. A statement that fails does not
   * end it: the script prints what it wants to know. `pooled` sends it through the pooler,
   * which takes no statement of the simple protocol: end each with \bind \g there.
   */
  script: (database: string, role: string, text: string, pooled?: boolean) => string;
  /** The schema of a database as `pg_dump` writes it, owners and rights included. */
  dumpSchema: (database: string) => string;
  /**
   * Installs PgBouncer in the container and starts it with this configuration and list of
   * users, which the caller renders for `poolerPlace`. It needs the network, once a server.
   */
  startPooler: (files: { config: string; users: string }) => Promise<Pooler>;
  stop: () => void;
}

const superuser = 'postgres';
const secondsToWait = 60;
const needsRuntime =
  'this test needs a database in a container: start Docker (or set CONTAINER_CLI), then run the test again';
/** The containers this process started, by their names. Nothing else is ever stopped. */
const started = new Map<string, Made>();

// What this process made is removed in its exit event: see `removal.ts`. A stop signal ends
// the process without that event unless something asks for it. It is heard to the end:
// a second one would end the process while it removes what it made.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => process.exit(1));
}
// So does the end of whoever reads the results: the next line that is written fails.
// eslint-disable-next-line rcm/log-calls -- nothing is written: it hears that the stream has ended
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => process.exit(1));
}

/**
 * Starts a PostgreSQL that lives in memory and is published on a free port of the local
 * address only. Login is `trust` for that reason alone: the server holds invented rows
 * only, is reachable from this computer and from the other containers of its own network
 * only, and is removed with the test run, so no password exists.
 */
export function startServer({ cli = process.env.CONTAINER_CLI ?? 'docker' } = {}): Server {
  const server = made(cli);
  const name = `rcm-test-${server.id}`;
  // Before it is there: a start that is cut off can bring it all the same.
  server.isOpen = true;
  try {
    run(cli, [
      'run',
      '--detach',
      '--rm',
      `--name=${name}`,
      '--env=POSTGRES_HOST_AUTH_METHOD=trust',
      '--tmpfs=/var/lib/postgresql',
      '--publish=127.0.0.1::5432',
      `--publish=127.0.0.1::${String(poolerPlace.listen.port)}`,
      '--entrypoint=timeout',
      image,
      ...[String(secondsToLive), 'docker-entrypoint.sh', 'postgres'],
      // Nothing here outlives the run, so nothing needs to reach a disk.
      ...['fsync', 'synchronous_commit', 'full_page_writes'].flatMap((setting) => [
        '-c',
        `${setting}=off`,
      ]),
    ]);
  } catch (error) {
    if (!(error instanceof CutOff)) forget(server);
    // The program is there and could not start a container: most often it is not running.
    throw new Error(`${needsRuntime} (${(error as Error).message})`, { cause: error });
  }
  started.set(name, server);

  const inContainer = (args: string[], input?: string | Buffer, user = 'root'): string =>
    run(cli, ['exec', '--interactive', `--user=${user}`, name, ...args], input);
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
  const published = (inside: number): string => {
    const found = /:(\d+)\s*$/m.exec(run(cli, ['port', name, String(inside)]))?.[1];
    if (found === undefined) throw new Error(`${name} published no port for ${String(inside)}`);
    return found;
  };
  const port = published(5432);

  let databases = 0;
  return {
    container: name,
    createDatabase: () => {
      databases += 1;
      const database = `test_${String(databases)}`;
      psql(superuser, `CREATE DATABASE ${database}`);
      return database;
    },
    url: (database, role = superuser) => `postgres://${role}@127.0.0.1:${port}/${database}`,
    sql: psql,
    script: (database, role, text, pooled = false) =>
      inContainer(
        ['psql', '--username', role, '--host=127.0.0.1', '--dbname', database, '--no-psqlrc']
          .concat([`--port=${String(pooled ? poolerPlace.listen.port : poolerPlace.server.port)}`])
          .concat(['--quiet', '--tuples-only', '--no-align']),
        text,
      ).trim(),
    dumpSchema: (database) =>
      inContainer([
        'pg_dump',
        '--username',
        superuser,
        '--host=127.0.0.1',
        '--schema-only',
        database,
      ]),
    startPooler: async ({ config, users }) => {
      const { folder, listen } = poolerPlace;
      const packages = `${folder}-packages`;
      inContainer(['mkdir', '-p', packages]);
      for (const wanted of poolerPackages) {
        const bytes = await fetchPackage(wanted);
        inContainer(['sh', '-c', `cat > ${packages}/${wanted.file}`], bytes);
      }
      inContainer(['sh', '-c', `dpkg --install ${packages}/*.deb >/dev/null`]);
      const version = inContainer(['pgbouncer', '--version']);
      if (!version.startsWith(`PgBouncer ${poolerVersion}`)) {
        throw new Error(`the pooler is not ${poolerVersion}: ${version.split('\n')[0] ?? ''}`);
      }
      // It refuses to run as root, and nothing of it needs more than the server's own user.
      const asServer = (args: string[], input?: string): string =>
        inContainer(args, input, superuser);
      asServer(['mkdir', '-p', folder]);
      asServer(['sh', '-c', `cat > ${folder}/pgbouncer.ini`], config);
      asServer(['sh', '-c', `cat > ${folder}/users.txt`], users);
      asServer(['pgbouncer', '--daemon', `${folder}/pgbouncer.ini`]);
      const log = (): string => asServer(['cat', `${folder}/log`]);
      waitUntilReady(
        () => asServer(['pg_isready', '--host=127.0.0.1', `--port=${String(listen.port)}`]),
        `the pooler of ${name}`,
      );
      const poolerPort = published(listen.port);
      return {
        url: (database, role) => `postgres://${role}@127.0.0.1:${poolerPort}/${database}`,
        log,
      };
    },
    stop: () => {
      removeContainer(cli, name);
    },
  };
}

/** Removes a container that this process started, and refuses any other. */
export function removeContainer(cli: string, name: string): void {
  const server = started.get(name);
  if (server === undefined) throw new Error(`${name} was not started by this run`);
  started.delete(name);
  run(cli, ['rm', '--force', '--volumes', name]);
  server.isOpen = false;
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

/** A program of the containers that was ended by a signal: what it asked for can still come. */
class CutOff extends Error {}

function run(cli: string, args: string[], input?: string | Buffer): string {
  const { status, stdout, stderr, error } = spawnSync(cli, args, {
    encoding: 'utf8',
    input,
    maxBuffer: 1024 ** 3,
  });
  if (error) throw new Error(needsRuntime, { cause: error });
  if (wasCutOff(status)) throw new CutOff(`${cli} ${args[0] ?? ''} was cut off`);
  if (status !== 0) throw new Error(`${cli} ${args[0] ?? ''} failed: ${stderr.trim()}`);
  return stdout;
}
