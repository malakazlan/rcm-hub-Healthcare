import { exit } from '@rcm/schema';
import { runTables } from './command-run.ts';

// `node packages/shipped-tables/src/command.ts <load|show|release>`: how the operator brings
// a shipped table into the database. `load` reads its bundle from the standard input.
// eslint-disable-next-line rcm/log-calls -- a command for a person: its lines are its answer, and `runTables` keeps addresses and database texts out of them
const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };

// The first process of a container hears only the signals that it listens for. The end cuts
// the connection, and what was not committed is undone.
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.on(signal, () => process.exit(code));
}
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
