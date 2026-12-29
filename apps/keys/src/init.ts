import { writeSync } from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';

// `node apps/keys/src/init.ts`: makes the key of the platform before the first start.
process.title = 'rcm-keys';
// The first process of a container hears only the signals that it listens for, so this comes
// before the program is loaded. The end cuts the connection, and what was not committed is
// undone.
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
// Before the load as well: a failure during it is told like any other.
process.on('uncaughtException', () => {
  // Node would print the error with its message.
  writeSync(1, 'init: it failed by a mistake of ours\n');
  process.exit(1);
});
const { initialise } = await import('./init-run.ts');
const { writeOutput } = await import('./sink.ts');
// The load holds the only thread: a signal that came meanwhile is heard in the turn after it.
await turn();
process.exitCode = await initialise(process.env, writeOutput);
