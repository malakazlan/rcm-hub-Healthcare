import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isBuild } from '@rcm/logger';

/** What both programs are told by their environment. */
export interface StoreSettings {
  build: string;
  /** The pooler's address as the login of the key service. */
  database: string;
  rootFile: string;
}

/** The three files of the key door, as they were at the start. */
export interface DoorFiles {
  certificate: Buffer;
  key: Buffer;
  /** Who signs the certificates of the callers. */
  authority: Buffer;
}

export interface Settings extends StoreSettings {
  /** The health door, on this computer alone. */
  port: number;
  /** The key door, at every address. */
  keyPort: number;
  door: DoorFiles;
}

/** Every variable that begins so is one of these, or a typing mistake. */
const prefix = 'RCM_KEYS_';
const own = [
  'RCM_KEYS_PORT',
  'RCM_KEYS_DATABASE_URL',
  'RCM_KEYS_ROOT_FILE',
  'RCM_KEYS_SERVER_CERTIFICATE',
  'RCM_KEYS_SERVER_KEY',
  'RCM_KEYS_AUTHORITY',
];
const parameters = ['sslcert', 'sslkey', 'sslmode', 'sslrootcert'];

/**
 * Flags with which Node writes the memory of the process or the keys of its connections to a
 * file, or opens it to a debugger.
 */
const opening =
  /--(?:heap-?prof|heapsnapshot|report|inspect|cpu-prof|prof|diagnostic-dir|abort-on-uncaught-exception|tls-keylog|trace-tls)/;

/** Reads what `init` needs. The error names the variable and never its value. */
export function storeSettingsOf(env: NodeJS.ProcessEnv): StoreSettings {
  for (const name of Object.keys(env)) {
    if (name.startsWith(prefix) && !own.includes(name)) {
      throw wrong(name, `${name} is no setting of the key service: take it away or correct it`);
    }
  }
  // Node reads a quoted flag too, and one with low lines for its hyphens.
  const flags = (env.NODE_OPTIONS ?? '').replaceAll(/["'\\]/g, '').replaceAll('_', '-');
  if (opening.test(flags)) {
    throw wrong('NODE_OPTIONS', 'take the flags out of NODE_OPTIONS that write memory to a file');
  }
  const build = env.BUILD ?? 'dev';
  if (!isBuild(build)) throw wrong('BUILD', 'set BUILD to dev or to the hash of a commit');
  const database = env.RCM_KEYS_DATABASE_URL ?? '';
  if (!isAddressOfPooler(database)) {
    throw wrong(
      'RCM_KEYS_DATABASE_URL',
      'set RCM_KEYS_DATABASE_URL to a postgres:// address with the user rcm_key_service, no password, a database, sslmode=verify-full, sslrootcert, sslcert and sslkey',
    );
  }
  return { build, database, rootFile: pathOf(env, 'RCM_KEYS_ROOT_FILE') };
}

/** Reads every setting of the service, and the files of its door. */
export function settingsOf(env: NodeJS.ProcessEnv): Settings {
  const store = storeSettingsOf(env);
  const port = portOf(env, 'PORT');
  const keyPort = portOf(env, 'RCM_KEYS_PORT');
  if (keyPort === port) throw wrong('RCM_KEYS_PORT', 'RCM_KEYS_PORT and PORT are the same');
  const door = {
    certificate: fileOf(env, 'RCM_KEYS_SERVER_CERTIFICATE'),
    key: fileOf(env, 'RCM_KEYS_SERVER_KEY'),
    authority: fileOf(env, 'RCM_KEYS_AUTHORITY'),
  };
  for (const [name, file] of [
    ['RCM_KEYS_SERVER_CERTIFICATE', door.certificate],
    ['RCM_KEYS_AUTHORITY', door.authority],
  ] as const) {
    // A text that is none would pass for an authority that signed nobody.
    if (!isCertificate(file)) throw wrong(name, `the file of ${name} is not a certificate`);
  }
  return { ...store, port, keyPort, door };
}

/** The log writes the code of an error and not its message. */
export const withCode = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

const wrong = (name: string, message: string): Error =>
  withCode(`setting.${name.toLowerCase()}`, message);

function portOf(env: NodeJS.ProcessEnv, name: string): number {
  const text = env[name] ?? '';
  if (/^[1-9]\d{0,4}$/.test(text) && Number(text) <= 65_535) return Number(text);
  throw wrong(name, `set ${name} to a number from 1 to 65535`);
}

function pathOf(env: NodeJS.ProcessEnv, name: string): string {
  const path = env[name] ?? '';
  if (/^\/[^\p{Cc}]+$/u.test(path)) return path;
  throw wrong(name, `set ${name} to the whole path of a file`);
}

function fileOf(env: NodeJS.ProcessEnv, name: string): Buffer {
  const path = pathOf(env, name);
  try {
    return readFileSync(path);
  } catch {
    // Node's own error holds the path.
    throw wrong(name, `the file of ${name} cannot be read`);
  }
}

function isCertificate(file: Buffer): boolean {
  try {
    new X509Certificate(file);
    return true;
  } catch {
    return false;
  }
}

/** The error of a text that is no address holds the text, so it does not leave here. */
function isAddressOfPooler(text: string): boolean {
  // The check below would trim or drop these, and the driver would not.
  if (/[\s\p{Cc}]/u.test(text)) return false;
  try {
    const { protocol, username, password, hostname, pathname, searchParams } = new URL(text);
    // A name given twice, or another one, could undo what is asked for here.
    const isWhole = [...searchParams.keys()].sort().join() === parameters.join();
    const files = parameters.filter((name) => name !== 'sslmode');
    return (
      /^postgres(?:ql)?:$/.test(protocol) &&
      username === 'rcm_key_service' &&
      password === '' &&
      hostname !== '' &&
      pathname.length > 1 &&
      isWhole &&
      searchParams.get('sslmode') === 'verify-full' &&
      files.every((name) => searchParams.get(name)?.startsWith('/'))
    );
  } catch {
    return false;
  }
}
