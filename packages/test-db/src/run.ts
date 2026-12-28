import { runToEnd, wasCutOff, type Ended } from './removal.ts';

export const needsRuntime =
  'this test needs a database in a container: start Docker (or set CONTAINER_CLI), then run the test again';

/** A program of the containers that was ended by a signal: what it asked for can still come. */
export class CutOff extends Error {}

/** Runs a program of the containers to its end and returns what it printed. */
export function run(cli: string, args: string[], input?: string | Buffer): string {
  const { status, stdout, stderr, error } = runToEnd(cli, args, { input });
  // It may end before it has read all of its input: how it ended says why, and not that write.
  if (error && !('code' in error && error.code === 'EPIPE')) {
    throw new Error(needsRuntime, { cause: error });
  }
  return printed(`${cli} ${args[0] ?? ''}`, { status: status ?? -1, stdout, stderr });
}

/** What a program printed, or the error that says how it failed. */
export function printed(program: string, { status, stdout, stderr }: Ended): string {
  if (wasCutOff(status)) throw new CutOff(`${program} was cut off`);
  if (status !== 0) throw new Error(`${program} failed: ${stderr.trim()}`);
  return stdout;
}
