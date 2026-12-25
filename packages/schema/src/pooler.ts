import type { Login } from './roles.ts';

/** Where a pooler stands: what differs between a test and a deployment. */
export interface PoolerPlace {
  /** The folder of its log and of the file that holds its process number. */
  folder: string;
  listen: { address: string; port: number };
  /** PostgreSQL, as the pooler reaches it. */
  server: { host: string; port: number };
  /** How a client proves which role it is: the pooler's own settings for it, by name. */
  login: Record<string, string>;
}

/**
 * The pooler's limits stand this many milliseconds above the role's own, so that the
 * role's limit answers first and the pooler's is the one no client can lift.
 */
export const margin = 2000;

const plainName = /^[a-z][a-z0-9_]*$/;
const plainValue = /^[A-Za-z0-9_./:-]+$/;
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
const pooled = (logins: Login[]): (Login & { pool: { wait: number } })[] =>
  logins.filter((login): login is Login & { pool: { wait: number } } => login.pool !== null);

/**
 * The configuration of PgBouncer, from the roles. One pool a pooled role, as large as the
 * role's connection limit; a connection serves one transaction and is cleared before the
 * next; no statement is kept prepared, and the simple protocol, which could send several
 * statements at once, is refused. A role that is not pooled has no line, and the list of
 * users has no line for it either, so it cannot log in here.
 */
export function renderPooler(logins: Login[], place: PoolerPlace): string {
  const roles = pooled(logins);
  for (const { name } of roles) {
    if (!plainName.test(name)) throw new Error(`"${name}" is not a plain name`);
  }
  // A value with a line break in it would add a setting of its own.
  for (const [setting, value] of Object.entries(place.login)) {
    if (!plainName.test(setting) || !plainValue.test(value)) {
      throw new Error(`the login setting ${setting} is not a plain name with a plain value`);
    }
  }
  const user = ({ name, connections, limits, pool }: (typeof roles)[number]): string => {
    const above = (limit: number | null, setting: string): string[] =>
      limit === null ? [] : [`${setting}=${inSeconds(limit + margin, `${name} ${setting}`)}`];
    return [
      `${name} = pool_size=${String(connections)}`,
      `query_wait_timeout=${inSeconds(pool.wait, `${name} query_wait_timeout`)}`,
      ...above(limits.statement, 'query_timeout'),
      ...above(limits.idleInTransaction, 'idle_transaction_timeout'),
      ...above(limits.transaction, 'transaction_timeout'),
    ].join(' ');
  };
  return [
    ';; Made from roles.ts by renderPooler: change the role there, never this text.',
    '[databases]',
    `* = host=${place.server.host} port=${String(place.server.port)}`,
    '',
    '[pgbouncer]',
    `listen_addr = ${place.listen.address}`,
    `listen_port = ${String(place.listen.port)}`,
    ...Object.entries(place.login).map(([setting, value]) => `${setting} = ${value}`),
    `logfile = ${place.folder}/log`,
    `pidfile = ${place.folder}/pid`,
    'pool_mode = transaction',
    'server_reset_query = DISCARD ALL',
    'server_reset_query_always = 1',
    'max_prepared_statements = 0',
    'disable_pqexec = 1',
    `max_db_connections = ${String(roles.reduce((sum, { connections }) => sum + connections, 0))}`,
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
