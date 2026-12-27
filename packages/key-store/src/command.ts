import { run } from '@rcm/schema';
import { keyTarget } from './target.ts';

// `keys <word>`: what a release runs against the database of the keys, in this order:
// `roles`, whose address names the database `postgres`, then `migrate` and `check`, whose
// addresses name `rcm_keys`. It stops at the first that does not exit with 0.
// eslint-disable-next-line rcm/log-calls -- a command for a person or a release: its lines are its answer, and `run` keeps addresses and database texts out of them
const output = { stdout: process.stdout, stderr: process.stderr };
process.exitCode = await run(process.argv.slice(2), process.env, output, {}, keyTarget);
