import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { attempted, secondsToLive, type Ended } from './deployed.ts';

/** What Compose makes, in the order in which it can go: what is in use cannot be removed. */
const kinds = [
  { kind: 'container', all: ['--all'], how: ['--force', '--volumes'] },
  { kind: 'volume', all: [], how: ['--force'] },
  { kind: 'network', all: [], how: [] },
] as const;

const made = (kind: string, all: readonly string[], name: string): string[] => {
  const label = `--filter=label=com.docker.compose.project=${name}`;
  const { status, stdout, stderr } = attempted([kind, 'ls', ...all, '--quiet', label]);
  if (status !== 0) throw new Error(`what is left of ${name} is not known: ${stderr.trim()}`);
  return stdout.split('\n').filter((line) => line !== '');
};

/** The identifiers of all that is there of a project, by the label that Compose gives it. */
export const leftOfProject = (name: string): string[] =>
  kinds.flatMap(({ kind, all }) => made(kind, all, name));

/** Removes all of a project, the commands that were run once included. */
export function removeProject(name: string): void {
  // What another program is taking away at this moment is in use a little longer.
  for (let tries = 0; tries < 40 && leftOfProject(name).length > 0; tries += 1) {
    for (const { kind, all, how } of kinds) {
      const found = made(kind, all, name);
      if (found.length > 0) attempted([kind, 'rm', ...how, ...found]);
    }
    if (leftOfProject(name).length > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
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
  remove: () => void;
}

/**
 * Its containers run exactly as the file says, so none of them can hold a time limit of
 * ours. A process of its own keeps watch instead: when this one is gone, however it ended,
 * or after the time that every container of a suite has, it removes the project.
 */
export function composeProject(
  prefix: string,
  file: string,
  values: Record<string, string>,
): Project {
  if (attempted(['compose', 'version']).status !== 0) {
    throw new Error('this test needs Docker Compose: install its plugin, then run the test again');
  }
  const name = `${prefix}-${randomBytes(6).toString('hex')}`;
  const watch = spawn(
    process.execPath,
    [join(import.meta.dirname, 'watch-project.ts'), name, String(secondsToLive)],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const remove = (): void => {
    removeProject(name);
    watch.kill('SIGKILL');
  };
  // Before the networks and the images that this project uses: see `containers`.
  process.prependOnceListener('exit', remove);
  return {
    name,
    compose: (...args) => {
      const { status, stdout, stderr, error } = spawnSync(
        process.env.CONTAINER_CLI ?? 'docker',
        ['compose', `--project-name=${name}`, `--file=${file}`, ...args],
        { encoding: 'utf8', env: { ...process.env, ...values } },
      );
      if (error) throw error;
      return { status: status ?? -1, stdout, stderr };
    },
    of: (service) => `${name}-${service}-1`,
    remove: () => {
      process.off('exit', remove);
      remove();
    },
  };
}
