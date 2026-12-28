import { setImmediate as turn } from 'node:timers/promises';

// `pnpm db <word>`: what a release runs against the database, in this order: `roles`,
// `migrate`, `check`. It stops at the first that does not exit with 0.

// The first process of a container hears only the signals that it listens for, so this comes
// before the program is loaded. The end cuts the connection, and what was not committed is
// undone.
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
const { run } = await import('./command-run.ts');
// The load holds the only thread: a signal that came meanwhile is heard in the turns of the
// loop after it, of which the first may be half over.
await turn();
await turn();

// eslint-disable-next-line rcm/log-calls -- a command for a person or a release: its lines are its answer, and `run` keeps addresses and database texts out of them
const output = { stdout: process.stdout, stderr: process.stderr };
process.exitCode = await run(process.argv.slice(2), process.env, output);
