import { runTables } from './command-run.ts';

// `node packages/shipped-tables/src/command.ts <load|show|release>`: how the operator brings
// a shipped table into the database. `load` reads its bundle from the standard input.
// eslint-disable-next-line rcm/log-calls -- a command for a person: its lines are its answer, and `runTables` keeps addresses and database texts out of them
const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
process.exitCode = await runTables(process.argv.slice(2), process.env, streams);
