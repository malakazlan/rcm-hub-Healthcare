import { spawnSync } from 'node:child_process';
import { createSecretKey, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keyStore, keyTarget, openKeyDatabase, type KeyStore } from '@rcm/key-store';
import { run } from '@rcm/schema';
import { freePort } from './run-server.ts';

const file = join(import.meta.dirname, '../../../keys/src/test-support/program.ts');

/** The certificates of a key door and of this server, made in a folder of a test. */
export function certificatesIn(folder: string): {
  /** The paths of this server's three files. */
  ofApi: { certificate: string; key: string; authority: string };
  /** The settings of the door. */
  ofDoor: Record<string, string>;
} {
  mkdirSync(folder);
  const openssl = (...words: string[]): void => {
    const { status, stderr, error } = spawnSync('openssl', words, {
      cwd: folder,
      encoding: 'utf8',
    });
    if (error) throw error;
    if (status !== 0) throw new Error(`openssl ${words[0] ?? ''}: ${stderr}`);
  };
  const pair = (name: string, subject: string, extensions: string[], ...signer: string[]): void => {
    openssl(
      ...['req', '-x509', '-config', '/dev/null', '-newkey', 'ec', '-noenc', '-days', '2'],
      ...['-pkeyopt', 'ec_paramgen_curve:P-256', '-subj', subject],
      ...['-keyout', `${name}.key`, '-out', `${name}.crt`],
      ...extensions.flatMap((one) => ['-addext', one]),
      ...signer,
    );
  };
  const signed = ['-CA', 'authority.crt', '-CAkey', 'authority.key'];
  const isNoAuthority = 'basicConstraints = critical, CA:FALSE';
  pair('authority', '/CN=an invented authority', [
    'basicConstraints = critical, CA:TRUE, pathlen:0',
    'keyUsage = critical, keyCertSign',
  ]);
  const ofServer = ['extendedKeyUsage = serverAuth', 'subjectAltName = DNS:localhost'];
  pair('door', '/CN=localhost', [isNoAuthority, ...ofServer], ...signed);
  pair('api', '/CN=id.api', [isNoAuthority, 'extendedKeyUsage = clientAuth'], ...signed);
  const authority = join(folder, 'authority.crt');
  return {
    ofApi: { certificate: join(folder, 'api.crt'), key: join(folder, 'api.key'), authority },
    ofDoor: {
      RCM_KEYS_SERVER_CERTIFICATE: join(folder, 'door.crt'),
      RCM_KEYS_SERVER_KEY: join(folder, 'door.key'),
      RCM_KEYS_AUTHORITY: authority,
    },
  };
}

export interface KeyDoor {
  /** The four settings by which the server finds the door. */
  settings: Record<string, string>;
  /** What the key service keeps its keys in. */
  store: KeyStore;
  /** The key service: its file, and the settings that it is started with. */
  program: { file: string; env: Record<string, string> };
  end: () => Promise<void>;
}

/** A new database of the keys, and what a key service over it is started with. */
export async function keyDoorOn(
  server: { url: (database: string, role?: string) => string },
  folder: string,
): Promise<KeyDoor> {
  const { ofApi, ofDoor } = certificatesIn(folder);
  const database = `rcm_keys_${randomBytes(4).toString('hex')}`;
  let said = '';
  const stream = { write: (text: string) => (said += text) };
  const { superuser, migration } = keyTarget.addresses;
  for (const [word, addresses] of [
    ['roles', { [superuser]: server.url('postgres') }],
    ['migrate', { [migration]: server.url(database, 'rcm_keys_migration') }],
  ] as const) {
    const output = { stdout: stream, stderr: stream };
    const code = await run([word], addresses, output, {}, { ...keyTarget, database });
    if (code !== 0) throw new Error(said);
  }
  const url = server.url(database, 'rcm_key_service');
  const own = openKeyDatabase({ connectionString: url, connections: 1 });
  const bytes = randomBytes(32);
  const root = createSecretKey(bytes);
  const store = keyStore({
    database: own,
    root: { keys: (version) => (version === 1 ? root : undefined), newest: 1 },
  });
  if (!(await store.createPlatform()).ok) throw new Error('the keys have no platform');
  const rootFile = join(folder, 'root.key');
  writeFileSync(rootFile, `1 ${bytes.toString('hex')}\n`, { mode: 0o400 });
  const [port, keyPort] = [await freePort(), await freePort()].map(String) as [string, string];
  const { certificate, key, authority } = ofApi;
  return {
    settings: {
      RCM_KEYS_URL: `https://localhost:${keyPort}`,
      RCM_KEYS_CERTIFICATE: certificate,
      RCM_KEYS_KEY: key,
      RCM_KEYS_AUTHORITY: authority,
    },
    store,
    program: {
      file,
      env: {
        ...{ BUILD: 'abc1234', PORT: port, RCM_KEYS_PORT: keyPort, ...ofDoor },
        // The database of a test has no certificates. The service looks whether they are there.
        RCM_KEYS_DATABASE_URL:
          'postgres://rcm_key_service@pooler:6432/rcm_keys?sslmode=verify-full' +
          `&sslrootcert=${authority}&sslcert=${authority}&sslkey=${authority}`,
        RCM_KEYS_ROOT_FILE: rootFile,
        TEST_KEYS_DATABASE: url,
      },
    },
    end: () => own.end(),
  };
}
