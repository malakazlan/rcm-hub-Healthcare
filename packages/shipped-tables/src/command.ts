import { setImmediate as turn } from 'node:timers/promises';

// `node packages/shipped-tables/src/command.ts <load|show|release>`: how the operator brings
// a shipped table into the database. `load` reads its bundle from the standard input.

// The first process of a container hears only the signals that it listens for, so this comes
// before the program is loaded. The end cuts the connection, and what was not committed is
// undone.
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
const { exit } = await import('@rcm/schema');
const { runTables } = await import('./command-run.ts');
// The load holds the only thread: a signal that came meanwhile is heard in the turns of the
// loop after it, of which the first may be half over.
await turn();
await turn();

// eslint-disable-next-line rcm/log-calls -- a command for a person: its lines are its answer, and `runTables` keeps addresses and database texts out of them
const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
// Whoever read the answer is gone, or its place is full: the work itself may be done.
streams.stdout.on('error', () => {
  streams.stderr.write(
    'shipped-tables: the answer could not be written: run `show` to see what is stored\n',
  );
  process.exit(exit.database);
});
// Without a place to say why, the code still says it.
streams.stderr.on('error', () => undefined);

process.exitCode = await runTables(process.argv.slice(2), process.env, streams);
