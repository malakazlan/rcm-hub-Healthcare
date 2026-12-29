import { accessSync, constants } from 'node:fs';
import { runIn } from './run.ts';
import type { Sandbox } from './sandbox.ts';

/** Throws the code when the program is not there. */
export function needed(path: string, code: string): string {
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    throw new Error(code);
  }
}

/**
 * A process with limits and without walls, for the tests and for a developer's machine: it
 * sees every file and the network of the user that starts it. Beyond its own group it cannot
 * be ended, so it is for our own children over our own invented files.
 */
export function plainSandbox(options: { root: string; prlimit?: string }): Sandbox {
  const prlimit = needed(options.prlimit ?? '/usr/bin/prlimit', 'sandbox.prlimit_missing');
  // An administrator writes to a file that is closed to writing: the child is none.
  const drop =
    process.getuid?.() === 0
      ? [
          needed('/usr/bin/setpriv', 'sandbox.setpriv_missing'),
          ...['--bounding-set=-all', '--inh-caps=-all', '--no-new-privs', '--'],
        ]
      : [needed('/usr/bin/setpriv', 'sandbox.setpriv_missing'), '--no-new-privs', '--'];
  return {
    run: ({ program: [name = '', ...words] }, run, read) =>
      runIn(
        {
          root: options.root,
          command: ({ input, output }, limits) => [
            prlimit,
            `--as=${String(limits.memoryBytes)}`,
            `--fsize=${String(limits.outputBytes)}`,
            `--nproc=${String(limits.processes)}`,
            // Behind the runner's clock, which knows why it ends a child; and first by a signal
            // of its own, which is told from the kill of a child without memory.
            `--cpu=${String(limits.seconds + 1)}:${String(limits.seconds + 2)}`,
            '--core=0',
            '--',
            ...drop,
            name === 'node' ? process.execPath : name,
            ...words,
            input,
            output,
          ],
        },
        run,
        read,
      ),
  };
}
