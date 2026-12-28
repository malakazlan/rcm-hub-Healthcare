import { setImmediate as turn } from 'node:timers/promises';

// `node apps/keys/src/root.ts make`: before the first start, in the volume of the root.
process.title = 'rcm-keys';
// The first process of a container hears only the signals that it listens for, so this comes
// before the program is loaded.
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
const { makeRoot } = await import('./root-run.ts');
const { writeOutput } = await import('./sink.ts');
// The load holds the only thread: a signal that came meanwhile is heard in the turns of the
// loop after it, of which the first may be half over.
await turn();
await turn();
// It gives the thread back when it is done, so no signal ends it half way.
process.exitCode = makeRoot(process.argv.slice(2), writeOutput);
