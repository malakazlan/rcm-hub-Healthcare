import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attempted, containers, secondsToLive, type Containers, type Ended } from './deployed.ts';

/** What Docker keeps, in the order in which it can go: what is in use cannot be removed. */
const kinds = [
  { kind: 'container', all: ['--all'], format: '{{.Names}}', how: ['--force', '--volumes'] },
  { kind: 'volume', all: [], format: '{{.Name}}', how: ['--force'] },
  { kind: 'network', all: [], format: '{{.Name}}', how: [] },
  // By its name: the same image may have another one, which is somebody else's.
  { kind: 'image', all: [], format: '{{.Repository}}:{{.Tag}}', how: ['--force'] },
] as const;

function namesOf({ kind, all, format }: (typeof kinds)[number], start: string): string[] {
  const { status, stdout, stderr } = attempted([kind, 'ls', ...all, `--format=${format}`]);
  if (status !== 0) throw new Error(`what is left of ${start} is not known: ${stderr.trim()}`);
  return stdout.split('\n').filter((name) => name.startsWith(start));
}
const foldersOf = (start: string): string[] =>
  readdirSync(tmpdir()).filter((name) => name.startsWith(start));

/** All that is there under a name that begins so: in Docker, and among the temporary folders. */
export const leftOf = (start: string): string[] => [
  ...kinds.flatMap((kind) => namesOf(kind, start)),
  ...foldersOf(start),
];

/** Removes all that has a name that begins so. */
export function removeNamed(start: string): void {
  // What another program is taking away at this moment is in use a little longer.
  for (let tries = 0; tries < 40 && leftOf(start).length > 0; tries += 1) {
    if (tries > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    for (const one of kinds) {
      const found = namesOf(one, start);
      if (found.length > 0) attempted([one.kind, 'rm', ...one.how, ...found]);
    }
    for (const folder of foldersOf(start)) {
      rmSync(join(tmpdir(), folder), { recursive: true, force: true });
    }
  }
}

/** A Compose file brought up under a name of this suite alone. */
export interface Project {
  name: string;
  /** Runs `docker compose` on the file, and returns how it ended. */
  compose: (...args: string[]) => Ended;
  /** The name of the container of a service. */
  of: (service: string) => string;
}

/** The containers of a suite that brings up a stack. All that it makes has its name first. */
export interface StackSuite extends Containers {
  name: string;
  project: (file: string, values: Record<string, string>) => Project;
}

/**
 * The containers of a stack run exactly as its file says, so none of them can hold a time
 * limit of ours. A process of its own keeps watch instead: when this one is gone, however it
 * ended, or after the time that every container of a suite has, it removes all of the suite.
 */
export function stackSuite(prefix: string): StackSuite {
  const name = `${prefix}-${randomBytes(6).toString('hex')}`;
  const suite = containers(name);
  const watch = spawn(
    process.execPath,
    [join(import.meta.dirname, 'watch-stack.ts'), name, String(secondsToLive)],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const removeAll = (): void => {
    process.off('exit', removeAll);
    removeNamed(name);
    suite.removeAll();
    watch.kill('SIGKILL');
  };
  // Before the containers of the suite remove what this project uses: see `containers`.
  process.prependOnceListener('exit', removeAll);

  function project(file: string, values: Record<string, string>): Project {
    if (attempted(['compose', 'version']).status !== 0) {
      throw new Error(
        'this test needs Docker Compose: install its plugin, then run the test again',
      );
    }
    const own = `${name}-stack`;
    return {
      name: own,
      compose: (...args) => {
        const { status, stdout, stderr, error } = spawnSync(
          process.env.CONTAINER_CLI ?? 'docker',
          ['compose', `--project-name=${own}`, `--file=${file}`, ...args],
          { encoding: 'utf8', env: { ...process.env, ...values } },
        );
        if (error) throw error;
        return { status: status ?? -1, stdout, stderr };
      },
      of: (service) => `${own}-${service}-1`,
    };
  }
  return { ...suite, name, project, removeAll };
}
