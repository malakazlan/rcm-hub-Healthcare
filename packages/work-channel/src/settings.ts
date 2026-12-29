/** How both programs read a setting. An error names the variable and never its value. */
import { accessSync, constants } from 'node:fs';

/** The log writes the code of an error and not its message. */
export const withCode = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });
export const wrong = (name: string, message: string): Error =>
  withCode(`setting.${name.toLowerCase()}`, message);

/** Every variable that begins with the prefix is one of our own, or a typing mistake. */
export function refuseUnknown(
  env: NodeJS.ProcessEnv,
  prefix: string,
  own: readonly string[],
): void {
  if (Object.keys(env).every((name) => !name.startsWith(prefix) || own.includes(name))) return;
  // The code of the log has no room for every name.
  throw withCode('setting.unknown', `a variable that begins with ${prefix} is no setting of ours`);
}

const files = ['sslcert', 'sslkey', 'sslrootcert'];

/** The pooler's address as this login. The error of a text that is none does not leave here. */
export function databaseOf(env: NodeJS.ProcessEnv, name: string, login: string): string {
  // Set to 0 it lets any certificate pass, that of the pooler too.
  if (env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined) {
    throw wrong('NODE_TLS_REJECT_UNAUTHORIZED', 'take NODE_TLS_REJECT_UNAUTHORIZED away');
  }
  const text = env[name] ?? '';
  if (isAddressOf(text, login)) return text;
  throw wrong(
    name,
    `set ${name} to a postgres:// address with the user ${login}, no password, a database, sslmode=verify-full, and sslrootcert, sslcert and sslkey, which can be read`,
  );
}

function isAddressOf(text: string, login: string): boolean {
  // The check below would trim or drop these, and the driver would not.
  if (/[\s\p{Cc}]/u.test(text) || !URL.canParse(text)) return false;
  const { protocol, username, password, hostname, pathname, searchParams } = new URL(text);
  // A name given twice, or another one, could undo what is asked for here.
  const isWhole = [...searchParams.keys()].sort().join() === [...files, 'sslmode'].sort().join();
  return (
    /^postgres(?:ql)?:$/.test(protocol) &&
    username === login &&
    password === '' &&
    hostname !== '' &&
    pathname.length > 1 &&
    isWhole &&
    searchParams.get('sslmode') === 'verify-full' &&
    files.every((name) => isThere(searchParams.get(name) ?? ''))
  );
}

/** The driver reads these files at each connection, and says then no more than that it failed. */
function isThere(path: string): boolean {
  if (!path.startsWith('/')) return false;
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const isPath = (text: string): boolean => /^\/[^\p{Cc}]+$/u.test(text);

export function pathOf(env: NodeJS.ProcessEnv, name: string): string {
  const path = env[name] ?? '';
  if (isPath(path)) return path;
  throw wrong(name, `set ${name} to the whole path of a file`);
}

/** The most bytes that the system takes for the path of a socket. */
export const longestSocketPath = 107;
/** A longer path the runtime would cut, and listen or connect somewhere else. */
export function socketPathOf(path: string, name: string): string {
  if (isPath(path) && Buffer.byteLength(path) <= longestSocketPath) return path;
  throw wrong(
    name,
    `a path of ${name} is whole and has at most ${String(longestSocketPath)} bytes`,
  );
}

/** A whole number from 1 to `most`, in digits alone; `usual` where nothing is said. */
export function numberOf(
  text: string | undefined,
  name: string,
  usual: number,
  most: number,
): number {
  if (text === undefined) return usual;
  if (/^[1-9]\d{0,4}$/.test(text) && Number(text) <= most) return Number(text);
  throw wrong(name, `set ${name} to a number from 1 to ${String(most)}`);
}
