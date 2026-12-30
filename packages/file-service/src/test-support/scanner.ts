import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { scanner, type Scanner } from '@rcm/scanner';

const deployed = join(import.meta.dirname, '../../../../deploy/scanner');
const pins = JSON.parse(readFileSync(join(deployed, 'pins.json'), 'utf8')) as {
  clamav: { image: string };
};
const cli = process.env.CONTAINER_CLI ?? 'docker';

export interface ScannerInContainer {
  client: Scanner;
  stop: () => void;
  /** Starts it when it does not run: with our own signature, or with one that nothing has. */
  start: (signature?: 'ours' | 'another') => Promise<void>;
  /** Gives the feed of signatures this age. */
  age: (seconds: number) => void;
  remove: () => void;
}

/** The scanner of the pinned image with the deployed configuration, no network and no feed. */
export function scannerInContainer(): ScannerInContainer {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-check-scan-'));
  const [databaseDirectory, sockets] = [join(folder, 'db'), join(folder, 'sock')];
  mkdirSync(databaseDirectory);
  mkdirSync(sockets);
  const client = scanner({ socket: join(sockets, 'clamd.sock'), databaseDirectory });
  // The scanner would not start with an invented feed: its file comes when it runs.
  const feed = join(databaseDirectory, 'daily.cld');
  let name = '';
  const age = (seconds: number): void => {
    writeFileSync(feed, 'invented');
    const at = Date.now() / 1000 - seconds;
    utimesSync(feed, at, at);
  };
  const stop = (): void => {
    if (name === '') return;
    execFileSync(cli, ['rm', '--force', '--volumes', name], { stdio: 'ignore' });
    name = '';
  };
  const start: ScannerInContainer['start'] = async (signature = 'ours') => {
    for (const directory of [databaseDirectory, sockets]) {
      for (const file of readdirSync(directory)) rmSync(join(directory, file));
    }
    if (signature === 'ours') {
      copyFileSync(join(deployed, 'signatures/rcm.ndb'), join(databaseDirectory, 'rcm.ndb'));
    } else {
      const bytes = Buffer.from('invented bytes of no test').toString('hex');
      writeFileSync(join(databaseDirectory, 'another.ndb'), `RcmHub.Another:0:*:${bytes}\n`);
    }
    name = `rcm-check-scan-${randomBytes(6).toString('hex')}`;
    const user = `${String(process.getuid?.())}:${String(process.getgid?.())}`;
    execFileSync(
      cli,
      [
        ...['run', '--detach', '--rm', `--name=${name}`, '--network=none', '--read-only'],
        ...['--tmpfs=/tmp', `--user=${user}`, `--volume=${databaseDirectory}:/var/lib/clamav:ro`],
        `--volume=${join(deployed, 'clamd.conf')}:/etc/clamav/clamd.conf:ro`,
        ...[`--volume=${sockets}:/run/clamav`, '--entrypoint=timeout', pins.clamav.image],
        // It ends by itself when the test was killed.
        ...['900', 'clamd', '--config-file=/etc/clamav/clamd.conf'],
      ],
      { stdio: 'ignore' },
    );
    const deadline = Date.now() + 60_000;
    while (!(await client.ping()).ok) {
      if (Date.now() > deadline) throw new Error('the scanner did not answer in 60 s');
      await setTimeout(100);
    }
    age(60);
  };
  const remove = (): void => {
    try {
      stop();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
  return { client, stop, start, age, remove };
}
