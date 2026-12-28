import { initialise } from './init-run.ts';
import { writeOutput } from './sink.ts';

// `node apps/keys/src/init.ts`: makes the key of the platform before the first start.
process.title = 'rcm-keys';
// The first process of a container hears only the signals that it listens for. The end cuts
// the connection, and what was not committed is undone.
process.on('uncaughtException', () => {
  // Node would print the error with its message.
  writeOutput('init: it failed by a mistake of ours\n');
  process.exit(1);
});
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
process.exitCode = await initialise(process.env, writeOutput);
