import { createSecretKey, type KeyObject } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { KeyClientOptions } from '@rcm/key-client';
import { isBuild } from '@rcm/logger';
import type { Child } from '@rcm/sandbox';
import { logins } from '@rcm/schema';
import { databaseOf } from '@rcm/work-channel';
import { originOf, type SessionSettings } from './session-gate.ts';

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
  /** The directories of the store and of the quarantine, or null: a server without files. */
  files: { store: string; quarantine: string } | null;
  /** The directory in which a file is verified before it leaves, or null: nothing leaves. */
  downloads: string | null;
  /** What the pictures of pages are drawn with and where they stand, or null: no page is shown. */
  pages: { cache: string; cacheBytes: number; sandboxRoot: string; child: Child } | null;
  /** What the server may hold: under `start`, the files of a list alone. */
  profile: 'dev' | 'start';
  /** The SHA-256 of each file of that list, or null for whatever comes. */
  acceptedHashes: ReadonlySet<string> | null;
  /** The way to the key service, or null: a server without keys. */
  keys: KeySettings | null;
  /** What lets a page of ours in with a session, or null: whoever calls is signed out. */
  sessions: SessionSettings | null;
  /** What says whose session a token names; there when sessions are on, and only then. */
  resolver: { address: string; connections: number } | null;
  /** How many proxies of ours stand before the server. */
  proxyHops: number;
}

/** The door of the key service, and the paths of what this server shows and believes there. */
export type KeySettings = Pick<
  KeyClientOptions,
  'address' | 'serverName' | 'certificate' | 'key' | 'authority'
>;

/** Nothing outside this computer reaches a server that was not told otherwise. */
export const localAddress = '127.0.0.1';

/** As many as the role has in all; none when it is not declared, which refuses the start. */
const connectionsOf = (login: string): number =>
  logins.find(({ name }) => name === login)?.connections ?? 0;
const declaredConnections = connectionsOf('rcm_application');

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
  const files = filesOf(env);
  const downloads = downloadsOf(env, files);
  const pages = pagesOf(env, files, downloads);
  const keys = keysOf(env);
  const sessions = sessionsOf(env);
  const hops = env.RCM_PROXY_HOPS ?? '0';
  if (!/^[0-3]$/.test(hops)) {
    throw wrong('RCM_PROXY_HOPS', 'set RCM_PROXY_HOPS to a number from 0 to 3');
  }
  return {
    ...{ port, host, build, database, connections, files, downloads, pages },
    ...{ ...profileOf(env), keys, sessions },
    resolver: sessions === null ? null : resolverOf(env),
    proxyHops: Number(hops),
  };
}

/** The log writes the code of an error and not its message. */
export const withCode = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

/** A whole number from 1 to `most`, written in digits alone; null for anything else. */
function countOf(text: string, most: number): number | null {
  const count = Number(text);
  return /^[1-9]\d{0,4}$/.test(text) && count <= most ? count : null;
}

/** The two directories of the files. The quarantine stands apart from the store. */
function filesOf({
  RCM_FILE_STORE_DIR: store,
  RCM_UPLOAD_DIR: quarantine,
}: NodeJS.ProcessEnv): Settings['files'] {
  if (store === undefined && quarantine === undefined) return null;
  const refused = (message: string): Error => withCode('setting.file_dirs', message);
  if (store === undefined || quarantine === undefined) {
    const missing = store === undefined ? 'RCM_FILE_STORE_DIR' : 'RCM_UPLOAD_DIR';
    throw refused(`set ${missing} too: files need a store and a quarantine`);
  }
  const [realStore, realQuarantine] = (
    [
      ['RCM_FILE_STORE_DIR', store],
      ['RCM_UPLOAD_DIR', quarantine],
    ] as const
  ).map(([name, path]) => {
    const real = writableDirectory(path);
    if (real !== null) return real;
    throw refused(
      `set ${name} to the absolute path of a directory that is there and can be written`,
    );
  }) as [string, string];
  if (isWithin(realStore, realQuarantine) || isWithin(realQuarantine, realStore)) {
    throw refused(
      'set RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR to two directories, neither inside the other',
    );
  }
  return { store, quarantine };
}

/** The directory of the downloads: beside those of the files alone, and of nobody else. */
function downloadsOf(
  { RCM_DOWNLOAD_DIR: downloads }: NodeJS.ProcessEnv,
  files: Settings['files'],
): string | null {
  if (downloads === undefined) return null;
  const refused = (message: string): Error => withCode('setting.download_dir', message);
  if (files === null) {
    throw refused(
      'RCM_DOWNLOAD_DIR is read beside RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR: set them too',
    );
  }
  if (!isClosedDirectory(downloads)) {
    throw refused(
      'set RCM_DOWNLOAD_DIR to the absolute path of a directory that is there, can be written and is closed to others (0700)',
    );
  }
  if (!isApart(downloads, [files.store, files.quarantine])) {
    throw refused(
      'set RCM_DOWNLOAD_DIR to a directory of its own, neither inside nor around the store or the quarantine',
    );
  }
  return downloads;
}

/** The variables of the pictures of pages. All are read beside the first of them, and only then. */
const namesOfPages = [
  'RCM_PAGE_CACHE_BYTES',
  'RCM_SANDBOX_DIR',
  'RCM_PAGE_DRAW_VENV',
  'RCM_PAGE_DRAW_CODE',
] as const;
const [leastCache, mostCache] = [100 * 1024 ** 2, 1024 ** 4];

/**
 * The cache of the pictures, the directory in which their child runs and the child itself. The
 * two directories hold pages in clear: each is closed to others and apart from every other one.
 */
function pagesOf(
  env: NodeJS.ProcessEnv,
  files: Settings['files'],
  downloads: string | null,
): Settings['pages'] {
  const cache = env.RCM_PAGE_CACHE_DIR;
  if (cache === undefined) return null;
  if (files === null) {
    throw wrong(
      'RCM_PAGE_CACHE_DIR',
      'RCM_PAGE_CACHE_DIR is read beside RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR: set them too',
    );
  }
  const [bytes, sandboxRoot, venv, code] = namesOfPages.map((name) => {
    const value = env[name];
    if (value === undefined) throw wrong(name, `set ${name} too: pages are shown with all of it`);
    return value;
  }) as [string, string, string, string];
  const others = [files.store, files.quarantine, ...(downloads === null ? [] : [downloads])];
  for (const [name, path] of [
    ['RCM_PAGE_CACHE_DIR', cache],
    ['RCM_SANDBOX_DIR', sandboxRoot],
  ] as const) {
    if (!isClosedDirectory(path)) {
      throw wrong(
        name,
        `set ${name} to the absolute path of a directory that is there, can be written and is closed to others (0700)`,
      );
    }
    if (!isApart(path, others)) {
      throw wrong(name, `set ${name} to a directory of its own, neither inside nor around another`);
    }
    others.push(path);
  }
  const cacheBytes = Number(bytes);
  if (!/^[1-9]\d{0,12}$/.test(bytes) || cacheBytes < leastCache || cacheBytes > mostCache) {
    throw wrong(
      'RCM_PAGE_CACHE_BYTES',
      `set RCM_PAGE_CACHE_BYTES to a number from ${String(leastCache)} to ${String(mostCache)}`,
    );
  }
  return { cache, cacheBytes, sandboxRoot, child: drawingChild(venv, code) };
}

/** The child in Python, by the environment that was made for it and the folder of its code. */
function drawingChild(venv: string, code: string): Child {
  const interpreter = join(venv, 'bin/python');
  let home: string;
  try {
    if (!isAbsolute(venv)) throw new Error('no whole path');
    accessSync(interpreter, constants.X_OK);
    home = dirname(dirname(realpathSync(interpreter)));
  } catch {
    throw wrong(
      'RCM_PAGE_DRAW_VENV',
      'set RCM_PAGE_DRAW_VENV to the whole path of an environment that `uv sync --locked` made',
    );
  }
  try {
    if (!isAbsolute(code)) throw new Error('no whole path');
    accessSync(join(code, '__main__.py'), constants.R_OK);
  } catch {
    throw wrong(
      'RCM_PAGE_DRAW_CODE',
      'set RCM_PAGE_DRAW_CODE to the whole path of the folder of the program that draws pages',
    );
  }
  return {
    program: [interpreter, '-I', '-S', '-B', code],
    // Side by side: a jail cannot mount a directory below one that it has mounted.
    code: [home, venv, code],
  };
}

/** Whether a path is a directory to write in that is closed to others. */
function isClosedDirectory(path: string): boolean {
  const real = writableDirectory(path);
  // Windows has no such rights, and says that all may do everything.
  return real !== null && (process.platform === 'win32' || (statSync(real).mode & 0o077) === 0);
}

/** Whether a directory is neither inside nor around one of the others. All are there. */
function isApart(path: string, others: readonly string[]): boolean {
  const real = realpathSync(path);
  return others
    .map((other) => realpathSync(other))
    .every((other) => !isWithin(real, other) && !isWithin(other, real));
}

/** Where a directory really is, or null for a path that is none to write in. */
function writableDirectory(path: string): string | null {
  if (!isAbsolute(path)) return null;
  try {
    accessSync(path, constants.W_OK | constants.X_OK);
    return statSync(path).isDirectory() ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

/** Whether a path is this directory or stands under it. */
function isWithin(directory: string, path: string): boolean {
  const way = relative(directory, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** An error that names the variable by its code as well: the log writes that alone. */
const wrong = (name: string, message: string): Error =>
  withCode(`setting.${name.toLowerCase()}`, message);

const namesOfKeys = [
  'RCM_KEYS_URL',
  'RCM_KEYS_CERTIFICATE',
  'RCM_KEYS_KEY',
  'RCM_KEYS_AUTHORITY',
] as const;
/** With either, the runtime could believe an authority that is not ours. */
const undoing = ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED'];

/**
 * How the key service is reached. The files are not looked at: they are read for every call,
 * and without them, as without the service, the server serves all that needs no key.
 */
function keysOf(env: NodeJS.ProcessEnv): Settings['keys'] {
  if (namesOfKeys.every((name) => env[name] === undefined)) return null;
  const [url, ...paths] = namesOfKeys.map((name) => {
    const value = env[name];
    if (value === undefined) throw wrong(name, `set ${name} too: the key service needs all four`);
    return value;
  }) as [string, string, string, string];
  for (const name of undoing) {
    if (env[name] === undefined) continue;
    throw wrong(name, `take ${name} away: the key service is believed by its own authority`);
  }
  // A name and not the number of a computer, which no certificate of ours holds.
  const [, serverName = '', port = ''] =
    /^https:\/\/((?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*):([1-9]\d{0,4})$/.exec(url) ?? [];
  if (serverName === '' || Number(port) > 65_535) {
    throw wrong('RCM_KEYS_URL', 'set RCM_KEYS_URL to https://, a name and a port, and no more');
  }
  paths.forEach((path, at) => {
    const name = namesOfKeys[at + 1] ?? '';
    if (!/^\/[^\p{Cc}]+$/u.test(path)) throw wrong(name, `set ${name} to the whole path of a file`);
  });
  const [certificate, key, authority] = paths;
  return { address: `${serverName}:${port}`, serverName, certificate, key, authority };
}

/** Our origin and the secret of the proofs: both, or neither. One that is empty is not there. */
function sessionsOf({
  RCM_ORIGIN: given = '',
  RCM_PROOF_SECRET_FILE: path = '',
}: NodeJS.ProcessEnv): Settings['sessions'] {
  if (given === '' && path === '') return null;
  if (given === '' || path === '') {
    const missing = given === '' ? 'RCM_ORIGIN' : 'RCM_PROOF_SECRET_FILE';
    throw wrong(missing, `set ${missing} too: sessions need our origin and the secret`);
  }
  const origin = originOf(given);
  if (origin === null || !/^(?:https:|http:\/\/(?:localhost|127\.0\.0\.1)(?::|$))/.test(origin)) {
    throw wrong(
      'RCM_ORIGIN',
      'set RCM_ORIGIN to https://, a host and at most a port; http:// is for this computer alone',
    );
  }
  return { origin, secret: secretOf(path) };
}

/** The second way to the database, by a login that can do no more than ask for a session. */
function resolverOf(env: NodeJS.ProcessEnv): NonNullable<Settings['resolver']> {
  const [login, name] = ['rcm_resolve', 'RCM_RESOLVE_CONNECTIONS'] as const;
  const most = connectionsOf(login);
  const connections = countOf(env[name] ?? String(most), most);
  if (connections === null) {
    throw wrong(name, `set ${name} to a number from 1 to ${String(most)}`);
  }
  return { address: databaseOf(env, 'RCM_RESOLVE_DATABASE_URL', login), connections };
}

/** The bytes of a file that its owner alone can read, held where no log can print them. */
function secretOf(path: string): KeyObject {
  const refused = (word: string, message: string): Error =>
    withCode(`setting.rcm_proof_secret_file.${word}`, message);
  let file: number;
  try {
    if (!isAbsolute(path)) throw new Error('no whole path');
    // A pipe would hold the start until somebody writes to it.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw refused(
      'missing',
      'set RCM_PROOF_SECRET_FILE to the whole path of a file that is there and can be read',
    );
  }
  try {
    const { mode, size } = fstatSync(file);
    if ((mode & constants.S_IFMT) !== constants.S_IFREG) {
      throw refused('no_file', 'RCM_PROOF_SECRET_FILE does not name a file');
    }
    if ((mode & 0o077) !== 0) {
      throw refused(
        'open',
        'the file of RCM_PROOF_SECRET_FILE can be read by others than its owner',
      );
    }
    if (size < 32) {
      throw refused('short', 'the file of RCM_PROOF_SECRET_FILE holds fewer than 32 bytes');
    }
    return createSecretKey(readFileSync(file));
  } finally {
    closeSync(file);
  }
}

function profileOf({
  RCM_PROFILE: profile = 'dev',
  RCM_ACCEPTED_FILES: list,
}: NodeJS.ProcessEnv): Pick<Settings, 'profile' | 'acceptedHashes'> {
  if (profile === 'real') {
    throw withCode(
      'setting.profile',
      'RCM_PROFILE: real needs the signed gate record, which does not exist yet',
    );
  }
  if (profile === 'start') return { profile, acceptedHashes: hashesIn(list) };
  if (profile !== 'dev') throw withCode('setting.profile', 'set RCM_PROFILE to dev or start');
  if (list !== undefined) {
    throw withCode(
      'setting.accepted_files',
      'RCM_ACCEPTED_FILES is read under RCM_PROFILE=start alone: take it away',
    );
  }
  return { profile, acceptedHashes: null };
}

/** The hashes of a list: one a line, beside empty lines and those that begin with `#`. */
function hashesIn(path = ''): ReadonlySet<string> {
  const refused = (message: string): Error => withCode('setting.accepted_files', message);
  const text = textOf(path);
  if (text === null) {
    throw refused('set RCM_ACCEPTED_FILES to the absolute path of the list of accepted files');
  }
  const hashes = new Set<string>();
  for (const [index, line] of text.split('\n').entries()) {
    if (line === '' || line.startsWith('#')) continue;
    if (!/^[0-9a-f]{64}$/.test(line)) {
      throw refused(`RCM_ACCEPTED_FILES: line ${String(index + 1)} is not a SHA-256 in hex`);
    }
    hashes.add(line);
  }
  return hashes;
}

/** The text of a file at an absolute path, or null: the error of the system holds the path. */
function textOf(path: string): string | null {
  if (!isAbsolute(path)) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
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
