import { runIn, type Directories } from './run.ts';
import type { Child, Limits, Sandbox } from './sandbox.ts';

const mebibyte = 1024 ** 2;

interface Jail {
  nsjail: string;
  /** The file of the walls, `deploy/sandbox/file-child.cfg`. */
  config: string;
  /** The Node that the child runs, wherever this machine has it. */
  node: string;
}

/** The words that start a child in the jail. The walls are in the file, the numbers here. */
export function jailCommand(
  { nsjail, config, node }: Jail,
  { input, output }: Directories,
  { program: [name = '', ...words], code }: Child,
  limits: Limits,
): string[] {
  const mount = (from: string, to: string): string => {
    // A colon parts the two paths of a mount.
    if (from.includes(':') || to.includes(':')) throw new Error('sandbox.path');
    return `${from}:${to}`;
  };
  // Its own clocks stand a second behind the runner's, which knows why it ends a child.
  const seconds = String(limits.seconds + 1);
  return [
    nsjail,
    ...['--config', config],
    ...['--time_limit', seconds, '--rlimit_cpu', seconds],
    ...['--rlimit_as', String(Math.ceil(limits.memoryBytes / mebibyte))],
    ...['--rlimit_fsize', String(Math.ceil(limits.outputBytes / mebibyte))],
    ...['--rlimit_nproc', String(limits.processes)],
    ...['--bindmount_ro', mount(input, '/in'), '--bindmount', mount(output, '/out')],
    ...['--bindmount_ro', mount(node, '/usr/bin/node')],
    ...code.flatMap((path) => ['--bindmount_ro', mount(path, path)]),
    ...['--', name === 'node' ? '/usr/bin/node' : name, ...words, '/in', '/out'],
  ];
}

/** The sandbox of the reading machine: name spaces, no network, and a short list of calls. */
export const nsjailSandbox = (options: {
  root: string;
  nsjail: string;
  config: string;
}): Sandbox => ({
  run: (child, run, read) =>
    runIn(
      {
        root: options.root,
        command: (directories, limits) =>
          jailCommand({ ...options, node: process.execPath }, directories, child, limits),
        // What nsjail ends with when it could not build the jail.
        refusedCode: 255,
      },
      run,
      read,
    ),
});
