import type { Login } from './roles.ts';

/** Where a pooler stands: what differs between a test and a deployment. */
export interface PoolerPlace {
  /**
   * The folder of its log and of the file that holds its process number. `null` is a pooler
   * alone in its container: it logs to its standard error, needs no such file, and opens no
   * socket of its own, where its own user would be let in as the administrator.
   */
  folder: string | null;
  listen: { address: string; port: number };
  /** PostgreSQL, as the pooler reaches it. */
  server: { host: string; port: number };
  /** How a client proves which role it is: the pooler's own settings for it, by name. */
  login: Record<string, string>;
}

/**
 * The logins that the pooler serves: by the name of their database, or a list alone for a
 * database of any name. That only a test may give: the pooler remembers every name it is
 * asked for then, whether there is such a database or not.
 */
export type Served = Login[] | Record<string, Login[]>;

/**
 * The pooler's limits stand this many milliseconds above the role's own, so that the
 * role's limit answers first and the pooler's is the one no client can lift.
 */
export const margin = 2000;

/** PostgreSQL cuts a longer name off, and two that differ behind that would be one. */
export const plainName = /^[a-z][a-z0-9_]{0,62}$/;
const plainValue = /^[A-Za-z0-9_./:-]+$/;
type Pooled = Login & { pool: NonNullable<Login['pool']> };
const pooled = (logins: Login[]): Pooled[] =>
  logins.filter((login): login is Pooled => login.pool !== null);

/**
 * PgBouncer reads a role's time as whole seconds: on 1.26.2 a fraction was cut off, and
 * half a second became 0, which it takes as "no limit". So nothing else is ever written.
 */
function inSeconds(milliseconds: number, what: string): string {
  if (milliseconds <= 0 || milliseconds % 1000 !== 0) {
    throw new Error(`${what}: ${String(milliseconds)} ms is not a whole number of seconds`);
  }
  return String(milliseconds / 1000);
}

const isCount = (value: number, most: number): boolean =>
  Number.isInteger(value) && value >= 1 && value <= most;

/**
 * Refuses what would not be written as it was meant. Every value stands on a line of its
 * own in the file, so a space or a line break in one would be read as another setting.
 */
function refuseUnsound(roles: Pooled[], place: PoolerPlace): void {
  const seen = new Set<string>();
  for (const { name, connections, pool } of roles) {
    if (!plainName.test(name)) throw new Error(`"${name}" is not a plain name`);
    if (seen.has(name)) throw new Error(`${name} is declared twice`);
    seen.add(name);
    if (!isCount(connections, 10_000)) {
      throw new Error(`${name}: connections is not a count: ${String(connections)}`);
    }
    // Fewer callers than connections would leave a part of the pool nobody can reach.
    if (!isCount(pool.clients, 100_000) || pool.clients < connections) {
      throw new Error(`${name}: clients is not a count of at least its connections`);
    }
  }
  const values = {
    ...(place.folder === null ? {} : { folder: place.folder }),
    'listen address': place.listen.address,
    'server host': place.server.host,
  };
  for (const [what, value] of Object.entries(values)) {
    if (!plainValue.test(value)) throw new Error(`the ${what} is not a plain value`);
  }
  for (const [what, port] of Object.entries({
    listen: place.listen.port,
    server: place.server.port,
  })) {
    if (!isCount(port, 65_535)) throw new Error(`the ${what} port is not a port`);
  }
  for (const [setting, value] of Object.entries(place.login)) {
    if (!plainName.test(setting) || !plainValue.test(value)) {
      throw new Error(`the login setting ${setting} is not a plain name with a plain value`);
    }
  }
  // "any" lets in every name a caller states, listed or not.
  if (place.login.auth_type === 'any') throw new Error('auth_type "any" lets every role in');
}

const sum = (roles: Pooled[], count: (role: Pooled) => number, above = 0): string =>
  String(roles.reduce((total, role) => total + count(role), above));

/** As many connections as the roles of a database have together. None is written as no limit. */
function limitOf(name: string, roles: Pooled[]): string {
  if (roles.length === 0) throw new Error(`${name}: no login of it goes through the pooler`);
  return sum(roles, ({ connections }) => connections);
}

/** The pooler's own console, and what PostgreSQL makes every new database from. */
const reserved = ['pgbouncer', 'template0', 'template1'];

/**
 * A line for each database, with as many connections as its own roles have together: what
 * the roles of one take is never missing for another.
 */
const databaseLines = (served: Record<string, Login[]>, address: string): string[] =>
  Object.entries(served).map(([name, logins]) => {
    if (!plainName.test(name) || reserved.includes(name)) {
      throw new Error(`"${name}" is not the name of a database`);
    }
    return `${name} = ${address} max_db_connections=${limitOf(name, pooled(logins))}`;
  });

/**
 * The configuration of PgBouncer, from the roles. One pool a pooled role, as large as the
 * role's connection limit; a connection serves one transaction and is cleared before the
 * next; no statement is kept prepared, and the simple protocol, which could send several
 * statements at once, is refused. A role that is not pooled has no line, and the list of
 * users has no line for it either, so it cannot log in here.
 *
 * What the clearing does not put back is the seed of `random()`: nothing of ours may take
 * a secret or a key from it.
 */
export function renderPooler(served: Served, place: PoolerPlace): string {
  const isAny = Array.isArray(served);
  const roles = pooled(isAny ? served : Object.values(served).flat());
  refuseUnsound(roles, place);
  const user = ({ name, connections, limits, pool }: Pooled): string => {
    const above = (limit: number | null, setting: string, waited = 0): string[] =>
      limit === null
        ? []
        : [`${setting}=${inSeconds(limit + waited + margin, `${name} ${setting}`)}`];
    return [
      `${name} = pool_size=${String(connections)}`,
      `max_user_client_connections=${String(pool.clients)}`,
      `query_wait_timeout=${inSeconds(pool.wait, `${name} query_wait_timeout`)}`,
      // The pooler's clock for a statement starts when it is sent, the wait included.
      ...above(limits.statement, 'query_timeout', pool.wait),
      ...above(limits.idleInTransaction, 'idle_transaction_timeout'),
      ...above(limits.transaction, 'transaction_timeout'),
    ].join(' ');
  };
  const address = `host=${place.server.host} port=${String(place.server.port)}`;
  return [
    ';; Made from roles.ts by renderPooler: change the role there, never this text.',
    '[databases]',
    ...(isAny ? [`* = ${address}`] : databaseLines(served, address)),
    '',
    '[pgbouncer]',
    `listen_addr = ${place.listen.address}`,
    `listen_port = ${String(place.listen.port)}`,
    ...Object.entries(place.login).map(([setting, value]) => `${setting} = ${value}`),
    ...(place.folder === null
      ? ['unix_socket_dir =']
      : [`logfile = ${place.folder}/log`, `pidfile = ${place.folder}/pid`]),
    'pool_mode = transaction',
    'server_reset_query = DISCARD ALL',
    'server_reset_query_always = 1',
    'max_prepared_statements = 0',
    'disable_pqexec = 1',
    // PostgreSQL counts a connection whose caller went away for up to a second more and
    // refuses a new one meanwhile. The default would then answer "failing" for 15 seconds.
    'server_login_retry = 1',
    ...(isAny ? [`max_db_connections = ${limitOf('*', roles)}`] : []),
    // Whoever says nothing is sent away, and beside all callers of the roles there is room for
    // those who are still logging in.
    'client_login_timeout = 5',
    `max_client_conn = ${sum(roles, ({ pool }) => pool.clients, 200)}`,
    '',
    '[users]',
    ...roles.map(user),
    '',
  ].join('\n');
}

/**
 * The pooled roles as a list of users without passwords: for a place where the pooler
 * trusts the address, which is a test. A deployment proves a role by its certificate.
 */
export const renderPoolerUsers = (logins: Login[]): string =>
  pooled(logins)
    .map(({ name }) => `"${name}" ""\n`)
    .join('');
