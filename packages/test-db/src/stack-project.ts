import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { containers, secondsToLive, type Containers } from './deployed.ts';
import { runToEnd, type Ended } from './removal.ts';

/** A Compose file brought up under a name of this suite alone. */
export interface Project {
  name: string;
  /** Runs `docker compose` on the file, and returns how it ended. */
  compose: (...args: string[]) => Ended;
  /** The name of the container of a service. */
  of: (service: string) => string;
}

/** The containers of a suite that brings up a stack. */
export interface StackSuite extends Containers {
  project: (file: string, values: Record<string, string>) => Project;
}

/**
 * The containers of a stack run exactly as its file says, so none of them can hold a time
 * limit of ours. A process of its own keeps watch instead: when this one is gone by force,
 * or after the time that every container of a suite has, it removes all of the suite.
 */
export function stackSuite(prefix: string): StackSuite {
  const suite = containers(prefix);
  const watch = spawn(
    process.execPath,
    [join(import.meta.dirname, 'watch-stack.ts'), suite.id, String(secondsToLive)],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  // It waits for this process, and this process does not wait for it.
  watch.unref();
  (watch.stdin as unknown as Pick<Socket, 'unref'>).unref();
  // This comes after the clean-up of `removal.ts`. If that fails, the watch is still there.
  process.once('exit', () => watch.kill('SIGKILL'));

  function project(file: string, values: Record<string, string>): Project {
    if (suite.attempted(['compose', 'version']).status !== 0) {
      throw new Error(
        'this test needs Docker Compose: install its plugin, then run the test again',
      );
    }
    const name = suite.madeName('stack');
    return {
      name,
      compose: (...args) => {
        const { status, stdout, stderr, error } = runToEnd(
          process.env.CONTAINER_CLI ?? 'docker',
          ['compose', `--project-name=${name}`, `--file=${file}`, ...args],
          { env: { ...process.env, ...values } },
        );
        if (error) throw error;
        return { status: status ?? -1, stdout, stderr };
      },
      of: (service) => `${name}-${service}-1`,
    };
  }
  return {
    ...suite,
    project,
    removeAll: () => {
      suite.removeAll();
      watch.kill('SIGKILL');
    },
  };
}
