import { run } from './command-run.ts';

// `pnpm db <word>`: what a release runs against the database, in this order: `roles`,
// `migrate`, `check`. It stops at the first that does not exit with 0.
// eslint-disable-next-line rcm/log-calls -- a command for a person or a release: its lines are its answer, and `run` keeps addresses and database texts out of them
const output = { stdout: process.stdout, stderr: process.stderr };
process.exitCode = await run(process.argv.slice(2), process.env, output);
