import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { productRoles, roleDifferences, type DeclaredRoles } from './check-roles.ts';
import {
  AnotherDatabase,
  askDatabase,
  NotReached,
  openClient,
  type ConnectionOptions,
} from './connection.ts';
import { migrationsFolder } from './files.ts';
import { functions, type DeclaredFunction } from './functions.ts';
import {
  AnotherRunIsActive,
  describe,
  isMigrationLogin,
  migrate,
  MigrationsRefused,
  NotTheMigrationLogin,
  recordDifferences,
  waitForOtherRun,
} from './migrate.ts';
import { startProfile } from './months.ts';
import { RowsRefused, WrongList } from './release-rows.ts';
import { tables, type Table } from './tables.ts';

/** What the command exits with. A release goes on after 0 only. */
export const exit = { done: 0, differs: 1, misused: 2, database: 3, busy: 4 };

interface Stream {
  write: (text: string) => unknown;
}

export interface Output {
  stdout: Stream;
  stderr: Stream;
}

export type Environment = Record<string, string | undefined>;

/** What a test puts in the place of the target's own; the command itself gives none. */
export interface RunOptions {
  folder?: string;
  bootstrapFile?: string;
  waitForRunMs?: number;
  connectWithinMs?: number;
}

/** A word that stopped, with its exit code and what is said about it, a line each. */
export class Stopped extends Error {
  readonly code: number;
  readonly lines: string[];

  constructor(code: number, ...lines: string[]) {
    super(lines.join('\n'));
    this.code = code;
    this.lines = lines;
  }
}

export const migrationAddress = 'RCM_DATABASE_MIGRATION_URL';
const timeLimit = 'RCM_DATABASE_TIME_LIMIT_SECONDS';

/** A database that the command makes, migrates and checks, and all that is declared of it. */
export interface Target extends DeclaredRoles {
  /** What the command is called in its own lines. */
  command: string;
  /** The name of the database. Fixed in the code: no address decides it. */
  database: string;
  tables: Table[];
  functions: DeclaredFunction[];
  /** The folder of its migration files. */
  folder: string;
  /** The committed file of its roles, and the folder of the sources that write it. */
  bootstrapFile: string;
  sources: string;
  migrationLogin: string;
  /** The names of the variables that hold its addresses. */
  addresses: { superuser: string; migration: string };
  /** The months of its monthly tables; null when no table grows by month. */
  months: { made: number; alertBelow: number } | null;
  /** Whether a run of the migrations ends with a new key for the scope. */
  scopeKey: boolean;
  /** Whether `roles` makes the database when it is not there: it then begins in another one. */
  createDatabase: boolean;
}

/** The database that every server has, in which the making of another one begins. */
const maintenance = 'postgres';

export const productTarget: Target = {
  command: 'db',
  database: 'rcm',
  ...productRoles,
  tables,
  functions,
  folder: migrationsFolder,
  bootstrapFile: resolve(import.meta.dirname, '../bootstrap.sql'),
  sources: 'packages/schema/src',
  migrationLogin: 'rcm_migration',
  addresses: { superuser: 'RCM_DATABASE_SUPERUSER_URL', migration: migrationAddress },
  months: startProfile,
  scopeKey: true,
  // The server makes it when it starts for the first time.
  createDatabase: false,
};

/** What a word is given besides the environment. */
interface Limits extends ConnectionOptions {
  /** Aborted when the time of the command is over: it cuts every connection. */
  signal: AbortSignal;
  limitMs: number;
}
type Work = RunOptions & Limits;

/** The words of a command, in their order. Each does one thing, and gives its lines. */
export type Words = ReadonlyMap<
  string,
  (environment: Environment, limits: Limits) => Promise<string[]>
>;

/** Runs one word of the database command and gives its exit code. */
export const run = (
  words: string[],
  environment: Environment,
  output: Output,
  options: RunOptions = {},
  target: Target = productTarget,
): Promise<number> =>
  runWord(
    target.command,
    new Map([
      ['roles', (given, limits) => applyRoles(target, given, { ...options, ...limits })],
      ['migrate', (given, limits) => applyMigrations(target, given, { ...options, ...limits })],
      ['check', (given, limits) => compare(target, given, { ...options, ...limits })],
    ]) satisfies Words,
    words,
    environment,
    output,
  );

/**
 * Runs one word of a command that works on the database and gives its exit code. What it
 * did goes to the standard output and why it stopped to the standard error. Neither holds
 * an address or the text of a database error: that text can name a role, a host or a value
 * of a row.
 */
export async function runWord(
  command: string,
  known: Words,
  words: string[],
  environment: Environment,
  { stdout, stderr }: Output,
): Promise<number> {
  const [word = ''] = words;
  const work = known.get(word);
  if (words.length !== 1 || work === undefined) {
    // The word is not repeated: it could be an address in the wrong place.
    const names = [...known.keys()].join(', ').replace(/, (\w+)$/, ' or $1');
    stderr.write(`${command}: give one word: ${names}\n`);
    return exit.misused;
  }
  try {
    const limitMs = limitIn(environment);
    const done = await within(limitMs, (signal) => work(environment, { signal, limitMs }));
    for (const line of done) stdout.write(`${word}: ${line}\n`);
    return exit.done;
  } catch (error) {
    const { code, lines } = stoppedBy(error);
    for (const line of lines) stderr.write(`${word}: ${line}\n`);
    return code;
  }
}

/**
 * Ends what does not end by itself. No server and no lock can hold a release for longer,
 * and what was not committed when the connections are cut is gone.
 */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cut = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const isOver = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Before the cut, whose own error would otherwise be told in the place of this one.
      reject(
        new Stopped(
          exit.database,
          `stopped, because its ${String(ms / 1000)} seconds are over (${timeLimit}): see what the database waits for, then run again`,
        ),
      );
      cut.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(cut.signal), isOver]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Applies the generated file in one go: the database takes all of its statements or none.
 * Where the database is made first, a run that ended in between is completed by the next.
 *
 * The roles of two databases of one server are never made side by side: both runs change
 * what is of the whole server, and no lock of one database is seen in the other. A run that
 * failed so has changed nothing or a part, and is completed by running it again.
 */
async function applyRoles(
  target: Target,
  environment: Environment,
  {
    bootstrapFile = target.bootstrapFile,
    limitMs,
    waitForRunMs = limitMs / 2,
    ...connection
  }: Work,
): Promise<string[]> {
  const { database, sources, addresses, createDatabase } = target;
  const url = limited(addressIn(environment, addresses.superuser));
  // Before anything is done: an address that cannot be taken there makes no database.
  const urlOfMade = createDatabase ? inDatabase(url, database, addresses.superuser) : null;
  await connectedTo(createDatabase ? maintenance : database, url, connection, async (client) => {
    const isSuperuser = await holds(
      client,
      'SELECT rolsuper AS holds FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    if (!isSuperuser) {
      throw new Stopped(exit.misused, `${addresses.superuser} must name a superuser`);
    }
    const file = existsSync(bootstrapFile) ? readFileSync(bootstrapFile, 'utf8') : null;
    if (file !== renderBootstrap(target.owners, target.logins, sources)) {
      throw new Stopped(
        exit.differs,
        `bootstrap.sql is not what roles.ts gives: run \`node ${sources}/write-bootstrap.ts\``,
      );
    }
    if (urlOfMade === null) {
      await client.query(file);
      return;
    }
    // Held until the file is applied too: two at a time would change the same roles.
    await waitForOtherRun(client, waitForRunMs);
    await makeDatabase(client, database);
    await connectedTo(database, urlOfMade, connection, (made) => made.query(file));
  });
  return ['applied'];
}

/**
 * The same address with another database in it. Written anew, an address can come out with
 * another password: the driver reads a per cent sign that begins no code as itself, and then
 * every code beside it as well. So what it reads in the two is compared.
 */
function inDatabase(address: string, database: string, variable: string): string {
  const url = new URL(address);
  url.pathname = `/${encodeURIComponent(database)}`;
  const readIn = (text: string): Record<string, unknown> => {
    // The driver's own type does not name them.
    const { connectionParameters } = new Client({ connectionString: text }) as unknown as {
      connectionParameters: Record<string, unknown>;
    };
    // The password is there and is left out of a copy.
    return { ...connectionParameters, password: connectionParameters.password, database };
  };
  if (isDeepStrictEqual(readIn(address), readIn(url.href))) return url.href;
  throw new Stopped(
    exit.misused,
    `${variable} would read differently with another database in it: write each special sign in it as its code, as %25 for %`,
  );
}

/** What the server says when the name was taken by another session, before or in between. */
const isTaken = (error: unknown): boolean =>
  error instanceof DatabaseError && (error.code === '42P04' || error.code === '23505');

/**
 * Makes a database that is not there, with the encoding and the language of the product's,
 * or of the server's own where that is not there. From `template0`, which holds nothing of
 * anybody and which no session uses.
 */
async function makeDatabase(client: Client, database: string): Promise<void> {
  const { rows } = await client.query<{ is_there: boolean; statement: string }>(
    `SELECT EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = $1) AS is_there,
            pg_catalog.format(
              'CREATE DATABASE %I TEMPLATE template0 ENCODING %L LC_COLLATE %L LC_CTYPE %L',
              $1::text, pg_catalog.pg_encoding_to_char(d.encoding), d.datcollate, d.datctype)
            || CASE d.datlocprovider
                 WHEN 'c' THEN ' LOCALE_PROVIDER libc'
                 WHEN 'b' THEN pg_catalog.format(' LOCALE_PROVIDER builtin BUILTIN_LOCALE %L', d.datlocale)
                 WHEN 'i' THEN pg_catalog.format(' LOCALE_PROVIDER icu ICU_LOCALE %L', d.datlocale)
               END
            || CASE WHEN d.daticurules IS NULL THEN ''
                    ELSE pg_catalog.format(' ICU_RULES %L', d.daticurules) END AS statement
       FROM pg_catalog.pg_database d
      WHERE d.datname IN ($2, 'template0')
      ORDER BY d.datname = $2 DESC
      LIMIT 1`,
    [database, productTarget.database],
  );
  const [found] = rows;
  if (found === undefined) throw new Error('the server has no template0');
  if (found.is_there) return;
  try {
    await client.query(found.statement);
  } catch (error) {
    if (!isTaken(error)) throw error;
  }
}

async function applyMigrations(
  target: Target,
  environment: Environment,
  { folder = target.folder, limitMs, waitForRunMs = limitMs / 2, ...connection }: Work,
): Promise<string[]> {
  const { database, addresses, migrationLogin, months } = target;
  const url = addressIn(environment, addresses.migration);
  const isOurs = await connectedTo(database, url, connection, (client) =>
    isMigrationLogin(client, migrationLogin),
  );
  if (!isOurs) throw notTheLogin(addresses.migration, migrationLogin);
  const applied = await migrate({
    url,
    database,
    folder,
    waitForRunMs,
    tables: target.tables,
    owners: target.owners,
    logins: target.logins,
    monthsAhead: months === null ? null : months.made,
    scopeKey: target.scopeKey,
    signal: connection.signal,
  });
  return applied.length === 0 ? ['nothing to apply'] : applied.map((name) => `applied ${name}`);
}

/**
 * Compares the roles, the record of the migrations and the catalogue with what the
 * repository declares, and leaves the database as
 * it was: the first in a transaction that cannot write, the second in ones that are rolled
 * back, because it lets PostgreSQL make the declared policies on empty copies.
 */
async function compare(
  target: Target,
  environment: Environment,
  { folder = target.folder, ...connection }: Work,
): Promise<string[]> {
  const { database, months } = target;
  const url = limited(addressIn(environment, target.addresses.superuser));
  const ofRolesAndRecord = await connectedTo(database, url, connection, async (client) => {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const ofRoles = await roleDifferences(client, target);
    return [...ofRoles, ...(await recordDifferences(client, folder)).map(describe)];
  });
  const ofCatalogue = await catalogueDifferences(
    url,
    target.tables,
    months === null ? null : { now: new Date(), atLeast: months.alertBelow },
    target.functions,
    connection.signal,
    target,
  );
  const differences = [...ofRolesAndRecord, ...ofCatalogue].sort();
  if (differences.length > 0) throw new Stopped(exit.differs, ...differences);
  return ['no difference'];
}

/**
 * The address a variable holds. It names its role and its database, because the driver
 * would put the name of the system's user in the place of either.
 */
export function addressIn(environment: Environment, variable: string): string {
  const address = environment[variable] ?? '';
  const url = /^postgres(?:ql)?:\/\/[^\s#]+$/.test(address) ? URL.parse(address) : null;
  if (url !== null && url.username !== '' && url.pathname.length > 1 && isReadable(address)) {
    return address;
  }
  throw new Stopped(
    exit.misused,
    `${variable} must hold the address of the database, with a role and a database in it`,
  );
}

/**
 * The address with the limits of the superuser's sessions, which no role setting gives it.
 * The driver takes both from the address. The words are only added at its end: written
 * anew, an address could come out with another password.
 */
const limited = (address: string): string =>
  `${address}${address.includes('?') ? '&' : '?'}lock_timeout=5000&statement_timeout=60000`;

function limitIn(environment: Environment): number {
  const seconds = environment[timeLimit] ?? '600';
  if (/^[1-9]\d{0,3}$/.test(seconds) && Number(seconds) <= 3600) return Number(seconds) * 1000;
  throw new Stopped(
    exit.misused,
    `${timeLimit} must be a whole number from 1 to 3600, or not be set`,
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

/** One connection, closed whatever happens. */
async function connected<T>(
  url: string,
  options: ConnectionOptions,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await openClient(url, options);
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** A connection to the database of this name and to no other. */
const connectedTo = <T>(
  database: string,
  url: string,
  options: ConnectionOptions,
  work: (client: Client) => Promise<T>,
): Promise<T> =>
  connected(url, options, async (client) => {
    await askDatabase(client, database);
    return work(client);
  });

const notTheLogin = (address: string, login: string): Stopped =>
  new Stopped(exit.misused, `${address} must name the role ${login}`);

async function holds(client: Client, question: string): Promise<boolean> {
  const { rows } = await client.query<{ holds: boolean }>(question);
  return rows[0]?.holds === true;
}

function stoppedBy(error: unknown): Stopped {
  if (error instanceof Stopped) return error;
  if (error instanceof MigrationsRefused) {
    return new Stopped(exit.differs, ...error.findings.map(describe));
  }
  if (error instanceof RowsRefused) return new Stopped(exit.differs, ...error.problems);
  if (error instanceof WrongList) {
    return new Stopped(exit.misused, `the list is refused: ${error.message}`);
  }
  if (error instanceof NotTheMigrationLogin) {
    return notTheLogin(migrationAddress, productTarget.migrationLogin);
  }
  if (error instanceof AnotherDatabase) return new Stopped(exit.misused, error.message);
  if (error instanceof AnotherRunIsActive) {
    return new Stopped(
      exit.busy,
      'another run holds the database: wait until it has ended, then run again',
    );
  }
  if (error instanceof NotReached) {
    return new Stopped(
      exit.database,
      'the database could not be reached: see that it runs and that the address is right',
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
