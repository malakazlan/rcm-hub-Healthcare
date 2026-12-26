import { isIP } from 'node:net';
import { isBuild } from '@rcm/logger';
import { logins } from '@rcm/schema';

/** What the server is told by its environment. */
export interface Settings {
  port: number;
  /** The address it listens on. */
  host: string;
  build: string;
  /** The pooler's address as the application role, or null: a server without a database. */
  database: string | null;
  /** How many connections this process may hold. */
  connections: number;
}

/** Nothing outside this computer reaches a server that was not told otherwise. */
export const localAddress = '127.0.0.1';

/** As many as the role has in all; none when it is not declared, which refuses the start. */
const declaredConnections = logins.find(({ name }) => name === 'rcm_application')?.connections ?? 0;

/**
 * Reads every setting, and throws at the first that is wrong. The error names the
 * variable and never its value, which can be a password.
 */
export function settingsOf(env: NodeJS.ProcessEnv): Settings {
  const port = countOf(env.PORT ?? '4100', 65_535);
  if (port === null) throw withCode('setting.port', 'set PORT to a number from 1 to 65535');

  const host = env.LISTEN_HOST ?? localAddress;
  if (isIP(host) === 0) {
    throw withCode('setting.listen_host', 'set LISTEN_HOST to an IPv4 or IPv6 address');
  }

  const build = env.BUILD ?? 'dev';
  if (!isBuild(build)) {
    throw withCode('setting.build', 'set BUILD to dev or to the hash of a commit');
  }

  const database = env.RCM_DATABASE_URL ?? null;
  if (database !== null && !isDatabaseAddress(database)) {
    throw withCode(
      'setting.database_url',
      'set RCM_DATABASE_URL to a postgres:// address with a user and a database',
    );
  }

  const connections = countOf(
    env.RCM_DATABASE_CONNECTIONS ?? String(declaredConnections),
    declaredConnections,
  );
  if (connections === null) {
    throw withCode(
      'setting.database_connections',
      `set RCM_DATABASE_CONNECTIONS to a number from 1 to ${String(declaredConnections)}`,
    );
  }
  return { port, host, build, database, connections };
}

/** The log writes the code of an error and not its message. */
export const withCode = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

/** A whole number from 1 to `most`, written in digits alone; null for anything else. */
function countOf(text: string, most: number): number | null {
  const count = Number(text);
  return /^[1-9]\d{0,4}$/.test(text) && count <= most ? count : null;
}

/** The error of a text that is no address holds the text, so it does not leave here. */
function isDatabaseAddress(text: string): boolean {
  // The check below would trim or drop these, and the driver would not.
  if (/[\s\p{Cc}]/u.test(text)) return false;
  try {
    const { protocol, username, password, pathname } = new URL(text);
    // What cannot be decoded, the driver refuses at every connection.
    for (const part of [username, password, pathname]) decodeURIComponent(part);
    return /^postgres(?:ql)?:$/.test(protocol) && username !== '' && pathname.length > 1;
  } catch {
    return false;
  }
}
