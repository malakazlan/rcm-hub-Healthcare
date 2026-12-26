import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { roleDifferences } from './check-roles.ts';
import { migrationsFolder } from './files.ts';
import { AnotherRunIsActive, migrate, MigrationsRefused } from './migrate.ts';
import { logins, owners } from './roles.ts';

/** What the command exits with. A release goes on after 0 only. */
const exit = { done: 0, differs: 1, misused: 2, database: 3, busy: 4 };

interface Stream {
  write: (text: string) => unknown;
}

interface Output {
  stdout: Stream;
  stderr: Stream;
}

type Environment = Record<string, string | undefined>;

/** What a test puts in the place of the product's own; the command itself gives none. */
export interface RunOptions {
  folder?: string;
  bootstrapFile?: string;
  waitForRunMs?: number;
  connectWithinMs?: number;
}

/** A word that stopped, with its exit code and what is said about it, a line each. */
class Stopped extends Error {
  readonly code: number;
  readonly lines: string[];

  constructor(code: number, ...lines: string[]) {
    super(lines.join('\n'));
    this.code = code;
    this.lines = lines;
  }
}

const superuserAddress = 'RCM_DATABASE_SUPERUSER_URL';
const migrationAddress = 'RCM_DATABASE_MIGRATION_URL';
const migrationLogin = 'rcm_migration';
const committedBootstrap = resolve(import.meta.dirname, '../bootstrap.sql');

/** Each gives the lines of what it did. */
const works = new Map<string, (environment: Environment, options: RunOptions) => Promise<string[]>>(
  [
    ['roles', applyRoles],
    ['migrate', applyMigrations],
    ['check', compare],
  ],
);

/**
 * Runs one word of the database command and gives its exit code. What it did goes to the
 * standard output and why it stopped to the standard error. Neither holds an address or
 * the text of a database error: that text can name a role, a host or a value of a row.
 */
export async function run(
  words: string[],
  environment: Environment,
  { stdout, stderr }: Output,
  options: RunOptions = {},
): Promise<number> {
  const [word = ''] = words;
  const work = works.get(word);
  if (words.length !== 1 || work === undefined) {
    // The word is not repeated: it could be an address in the wrong place.
    stderr.write('db: give one word: roles, migrate or check\n');
    return exit.misused;
  }
  try {
    for (const line of await work(environment, options)) stdout.write(`${word}: ${line}\n`);
    return exit.done;
  } catch (error) {
    const { code, lines } = stoppedBy(error);
    for (const line of lines) stderr.write(`${word}: ${line}\n`);
    return code;
  }
}

/** Applies the generated file in one go: the database takes all of its statements or none. */
async function applyRoles(
  environment: Environment,
  { bootstrapFile = committedBootstrap, connectWithinMs }: RunOptions,
): Promise<string[]> {
  const url = addressIn(environment, superuserAddress);
  await connected(url, connectWithinMs, async (client) => {
    const isSuperuser = await holds(
      client,
      'SELECT rolsuper AS holds FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    if (!isSuperuser) {
      throw new Stopped(exit.misused, `${superuserAddress} must name a superuser`);
    }
    const file = existsSync(bootstrapFile) ? readFileSync(bootstrapFile, 'utf8') : null;
    if (file !== renderBootstrap(owners, logins)) {
      throw new Stopped(
        exit.differs,
        'bootstrap.sql is not what roles.ts gives: run `node packages/schema/src/write-bootstrap.ts`',
      );
    }
    await client.query(file);
  });
  return ['applied'];
}

async function applyMigrations(
  environment: Environment,
  { folder = migrationsFolder, waitForRunMs, connectWithinMs }: RunOptions,
): Promise<string[]> {
  const url = addressIn(environment, migrationAddress);
  // Both names: an address can make one role stand in for another from the start.
  const isMigrationLogin = await connected(url, connectWithinMs, (client) =>
    holds(
      client,
      `SELECT session_user = '${migrationLogin}' AND current_user = '${migrationLogin}' AS holds`,
    ),
  );
  if (!isMigrationLogin) {
    throw new Stopped(exit.misused, `${migrationAddress} must name the role ${migrationLogin}`);
  }
  const applied = await migrate({
    url,
    folder,
    ...(waitForRunMs === undefined ? {} : { waitForRunMs }),
  });
  return applied.length === 0 ? ['nothing to apply'] : applied.map((name) => `applied ${name}`);
}

/**
 * Compares the roles and the catalogue with their declarations, and leaves the database as
 * it was: the first in a transaction that cannot write, the second in ones that are rolled
 * back, because it lets PostgreSQL make the declared policies on empty copies.
 */
async function compare(
  environment: Environment,
  { connectWithinMs }: RunOptions,
): Promise<string[]> {
  const url = addressIn(environment, superuserAddress);
  const ofRoles = await connected(url, connectWithinMs, async (client) => {
    await client.query('BEGIN TRANSACTION READ ONLY');
    return await roleDifferences(client);
  });
  const differences = [...ofRoles, ...(await catalogueDifferences(url))].sort();
  if (differences.length > 0) throw new Stopped(exit.differs, ...differences);
  return ['no difference'];
}

/**
 * The address a variable holds. It names its role and its database, because the driver
 * would put the name of the system's user in the place of either.
 */
function addressIn(environment: Environment, variable: string): string {
  const address = environment[variable] ?? '';
  const url = /^postgres(?:ql)?:\/\/\S+$/.test(address) ? URL.parse(address) : null;
  if (url !== null && url.username !== '' && url.pathname.length > 1 && isReadable(address)) {
    return address;
  }
  throw new Stopped(
    exit.misused,
    `${variable} must hold the address of the database, with a role and a database in it`,
  );
}

/** Whether the driver can read the address. What it says when it cannot may repeat a part. */
function isReadable(address: string): boolean {
  try {
    new Client({ connectionString: address });
    return true;
  } catch {
    return false;
  }
}

/** One connection, closed whatever happens. A server that does not answer is not waited for. */
async function connected<T>(
  url: string,
  connectWithinMs = 10_000,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: connectWithinMs });
  // A connection that breaks says so on the next statement.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (error) {
    if (error instanceof DatabaseError) throw error;
    throw new Stopped(
      exit.database,
      'the database could not be reached: see that it runs and that the address is right',
    );
  }
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function holds(client: Client, question: string): Promise<boolean> {
  const { rows } = await client.query<{ holds: boolean }>(question);
  return rows[0]?.holds === true;
}

function stoppedBy(error: unknown): Stopped {
  if (error instanceof Stopped) return error;
  if (error instanceof MigrationsRefused) {
    return new Stopped(
      exit.differs,
      ...error.findings.map(
        ({ file, line, rule, reason }) => `${file}:${String(line)} ${rule}: ${reason}`,
      ),
    );
  }
  if (error instanceof AnotherRunIsActive) {
    return new Stopped(
      exit.busy,
      'another run holds the database: wait until it has ended, then run again',
    );
  }
  if (error instanceof DatabaseError) {
    return new Stopped(
      exit.database,
      `the database answered with the error ${error.code ?? 'without a code'}: its own log says more`,
    );
  }
  return new Stopped(
    exit.database,
    'stopped before its end, and not by an answer of the database: see that it runs, then run `check`, which names what is wrong there',
  );
}
