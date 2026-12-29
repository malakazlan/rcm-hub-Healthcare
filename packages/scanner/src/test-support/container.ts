import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { signatureProblems } from '../check-signatures.ts';
import { scanner } from '../client.ts';

/** What the scanner is deployed from: its configuration, its signatures and its pinned image. */
export const deployed = join(import.meta.dirname, '../../../../deploy/scanner');

export const pins = JSON.parse(readFileSync(join(deployed, 'pins.json'), 'utf8')) as {
  clamav: { version: string; image: string };
};

export interface TestScanner {
  /** The name of its container. A restart brings another one. */
  container: () => string;
  socket: string;
  databaseDirectory: string;
  stop: () => Promise<void>;
  /** Starts another in its place, which does not know our signature: it finds nothing. */
  restartClean: () => Promise<void>;
}

const cli = process.env.CONTAINER_CLI ?? 'docker';
const secondsToLive = 900;
const secondsToWait = 60;
/** A signature that no test sends the bytes of: the scanner does not start without any. */
const anotherSignature = `RcmHub.Another:0:*:${Buffer.from('invented bytes of no test').toString('hex')}\n`;

/**
 * Starts the scanner of the pinned image with the deployed configuration, no network and a copy
 * of our own signatures, whose checksums are compared first. The test removes it at its end,
 * and a container whose test was killed ends by itself.
 */
export async function startScanner(
  t: TestContext,
  { signatures = join(deployed, 'signatures') } = {},
): Promise<TestScanner> {
  const problems = signatureProblems(signatures);
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const folder = await mkdtemp(join(tmpdir(), 'rcm-scan-'));
  const databaseDirectory = join(folder, 'db');
  const socketDirectory = join(folder, 'sock');
  const socket = join(socketDirectory, 'clamd.sock');
  let container = '';

  const stop = async (): Promise<void> => {
    if (container === '') return;
    await run(['rm', '--force', '--volumes', container]);
    container = '';
  };
  const start = async (): Promise<void> => {
    container = `rcm-scan-${randomBytes(6).toString('hex')}`;
    await run([
      'run',
      '--detach',
      '--rm',
      `--name=${container}`,
      '--network=none',
      '--read-only',
      '--tmpfs=/tmp',
      ...sameUser(),
      `--volume=${databaseDirectory}:/var/lib/clamav:ro`,
      `--volume=${join(deployed, 'clamd.conf')}:/etc/clamav/clamd.conf:ro`,
      `--volume=${socketDirectory}:/run/clamav`,
      '--entrypoint=timeout',
      pins.clamav.image,
      ...[String(secondsToLive), 'clamd', '--config-file=/etc/clamav/clamd.conf'],
    ]);
    const client = scanner({ socket, databaseDirectory });
    const deadline = Date.now() + secondsToWait * 1000;
    while (!(await client.ping()).ok) {
      if (Date.now() > deadline) {
        throw new Error(`${container} did not answer in ${String(secondsToWait)} s`);
      }
      await wait(100);
    }
  };

  t.after(async () => {
    try {
      await stop();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
  await mkdir(databaseDirectory);
  await mkdir(socketDirectory);
  for (const file of await readdir(signatures)) {
    if (!file.endsWith('.sha256')) {
      await copyFile(join(signatures, file), join(databaseDirectory, file));
    }
  }
  await start();

  return {
    container: () => container,
    socket,
    databaseDirectory,
    stop,
    restartClean: async () => {
      await stop();
      // A scanner that was ended by force leaves its socket behind.
      for (const directory of [databaseDirectory, socketDirectory]) {
        for (const file of await readdir(directory)) await rm(join(directory, file));
      }
      await writeFile(join(databaseDirectory, 'another.ndb'), anotherSignature);
      await start();
    },
  };
}

/** Runs a program of the containers and returns what it printed. */
export async function run(args: string[]): Promise<string> {
  try {
    return (await promisify(execFile)(cli, args)).stdout;
  } catch (error) {
    // The program is not there, or it is and could not do it: most often Docker is not running.
    const { message } = error as Error;
    throw new Error(`this test needs a scanner in a container: start Docker (${message})`, {
      cause: error,
    });
  }
}

/** The socket is open to its owner's group only: the scanner runs as whoever runs the test. */
function sameUser(): string[] {
  const { getuid, getgid } = process;
  return getuid && getgid ? [`--user=${String(getuid())}:${String(getgid())}`] : [];
}
