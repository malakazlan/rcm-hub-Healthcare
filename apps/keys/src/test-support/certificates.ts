import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Pair {
  cert: string;
  key: string;
}

export interface Authority {
  cert: string;
  /** A certificate for this subject, as `/CN=id.api`, from and until so many days from now. */
  issue: (subject: string, days?: { from?: number; until?: number }) => Pair;
}

export interface Workshop {
  folder: string;
  authority: () => Authority;
  /** Writes a file that only this user reads, and gives its path. */
  write: (name: string, text: string | Uint8Array) => string;
  remove: () => void;
}

const settings = `[ca]
default_ca = own
[own]
database = index
new_certs_dir = .
rand_serial = yes
default_md = sha256
policy = any
unique_subject = no
[any]
commonName = supplied
[client]
basicConstraints = critical, CA:FALSE
extendedKeyUsage = clientAuth
[server]
basicConstraints = critical, CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost
`;

/** A time as `openssl ca` takes it. */
const timeIn = (days: number): string =>
  `${new Date(Date.now() + days * 86_400_000).toISOString().replaceAll(/[-:T]|\..*/g, '')}Z`;

/** A folder in which certificates are made while a test runs. Nothing of it stays. */
export function workshop(): Workshop {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-keys-'));
  const remove = (): void => {
    rmSync(folder, { recursive: true, force: true });
  };
  // An interrupted run ends before its last hook.
  process.once('exit', remove);
  let count = 0;
  const openssl = (cwd: string, ...words: string[]): void => {
    const { status, stderr, error } = spawnSync('openssl', words, { cwd, encoding: 'utf8' });
    if (error) throw error;
    if (status !== 0) throw new Error(`openssl ${words[0] ?? ''}: ${stderr}`);
  };
  const makeKey = (cwd: string, file: string): void => {
    openssl(
      cwd,
      ...['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', file],
    );
  };
  return {
    folder,
    write: (name, text) => {
      const path = join(folder, name);
      writeFileSync(path, text, { mode: 0o600 });
      return path;
    },
    remove,
    authority() {
      count += 1;
      const own = join(folder, `authority-${String(count)}`);
      const read = (file: string): string => readFileSync(join(own, file), 'utf8');
      mkdirSync(own);
      writeFileSync(join(own, 'settings'), settings);
      writeFileSync(join(own, 'index'), '');
      makeKey(own, 'authority.key');
      openssl(
        own,
        ...['req', '-x509', '-config', '/dev/null', '-key', 'authority.key', '-days', '2'],
        ...['-subj', '/CN=an invented authority', '-out', 'authority.crt'],
        ...['-addext', 'basicConstraints = critical, CA:TRUE, pathlen:0'],
        ...['-addext', 'keyUsage = critical, keyCertSign'],
      );
      return {
        cert: read('authority.crt'),
        issue(subject, { from = -1, until = 1 } = {}) {
          count += 1;
          const name = `pair-${String(count)}`;
          makeKey(own, `${name}.key`);
          openssl(
            own,
            ...['req', '-new', '-config', '/dev/null', '-key', `${name}.key`],
            ...['-subj', subject, '-out', `${name}.request`],
          );
          openssl(
            own,
            ...['ca', '-batch', '-notext', '-config', 'settings', '-in', `${name}.request`],
            ...['-cert', 'authority.crt', '-keyfile', 'authority.key', '-out', `${name}.crt`],
            ...['-startdate', timeIn(from), '-enddate', timeIn(until)],
            ...['-extensions', subject === '/CN=localhost' ? 'server' : 'client'],
          );
          return { cert: read(`${name}.crt`), key: read(`${name}.key`) };
        },
      };
    },
  };
}
