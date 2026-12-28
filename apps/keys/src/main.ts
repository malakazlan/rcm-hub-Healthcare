import { setImmediate as turn } from 'node:timers/promises';

// The name that the machine shows for the process, whatever its command line holds.
process.title = 'rcm-keys';
// The first process of a container hears only the signals that it listens for, so this comes
// before the program is loaded.
const early = (
  [
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const
).map(([signal, code]) => {
  const end = (): never => process.exit(code);
  process.on(signal, end);
  return { signal, end };
});
const { serve } = await import('./serve.ts');
// The load holds the only thread: a signal that came meanwhile is heard in the turns of the
// loop after it, of which the first may be half over.
await turn();
await turn();
// It listens for the signals itself before it waits for anything: from then on a stop is its own.
const served = serve(process.env);
for (const { signal, end } of early) process.off(signal, end);
await served;
