import { names } from '@rcm/file-child-contract';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { FailedRun, Limits, Outcome, Run } from './sandbox.ts';

export interface Directories {
  input: string;
  output: string;
}

/** What differs between the two shapes. */
export interface Shape {
  root: string;
  /** The program to start and its words. */
  command: (directories: Directories, limits: Limits) => string[];
  /** The code with which the shape itself ends when it could not start the child. */
  refusedCode?: number;
}

type Failure = Omit<Extract<Outcome<never>, { ok: false }>, 'elapsedMs' | 'ok'>;

const errorBytesKept = 4_096;
/** How long the processes of a run may take to go after they were killed. */
const endingMs = 5_000;

export async function runIn<T>(
  shape: Shape,
  { input, limits }: Run,
  read: (outputDir: string) => Promise<T>,
): Promise<Outcome<T>> {
  const started = performance.now();
  const elapsedMs = (): number => performance.now() - started;
  const folder = join(shape.root, randomUUID());
  const directories = { input: join(folder, 'in'), output: join(folder, 'out') };
  try {
    let command: string[];
    try {
      await prepare(folder, directories, input);
      command = shape.command(directories, limits);
    } catch {
      // The error names a path.
      return { ok: false, reason: 'refused_to_start', elapsedMs: elapsedMs() };
    }
    const failure =
      (await runChild(command, folder, limits, shape.refusedCode)) ??
      (await answerFault(directories.output, limits));
    if (failure !== null) return { ok: false, ...failure, elapsedMs: elapsedMs() };
    try {
      return { ok: true, answer: await read(directories.output), elapsedMs: elapsedMs() };
    } catch {
      // What was wrong with it could repeat what it says.
      return { ok: false, reason: 'answer_malformed', elapsedMs: elapsedMs() };
    }
  } finally {
    await remove(folder);
  }
}

/** One file and one request that cannot be written, and an empty directory beside them. */
async function prepare(
  folder: string,
  { input, output }: Directories,
  { path, request }: Run['input'],
): Promise<void> {
  await mkdir(folder, { mode: 0o700 });
  await mkdir(input, { mode: 0o700 });
  await mkdir(output, { mode: 0o700 });
  await copyFile(path, join(input, names.input));
  await writeFile(join(input, names.request), JSON.stringify(request));
  await chmod(join(input, names.input), 0o400);
  await chmod(join(input, names.request), 0o400);
  await chmod(input, 0o500);
}

/** Runs the child to its end and ends every process of its group. Null when it ended well. */
async function runChild(
  command: string[],
  folder: string,
  limits: Limits,
  refusedCode: number | undefined,
): Promise<Failure | null> {
  // A file and no pipe, because Node makes its pipes of sockets and the child gets none. Its
  // length is all that is read of it.
  const errors = join(folder, 'errors');
  const file = await open(errors, 'wx', 0o600);
  let failure: Failure | null;
  try {
    failure = await ended(command, folder, file.fd, limits.seconds, refusedCode);
  } finally {
    await file.close();
  }
  if (failure === null) return null;
  const said = Math.min(errorBytesKept, (await lstat(errors)).size);
  return said === 0 ? failure : { ...failure, errorBytes: said };
}

async function ended(
  [program = '', ...words]: string[],
  cwd: string,
  errors: number,
  seconds: number,
  refusedCode: number | undefined,
): Promise<Failure | null> {
  const child = spawn(program, words, {
    cwd,
    env: {},
    stdio: ['ignore', 'ignore', errors],
    // The leader of a group of its own, by which it is ended with all it started.
    detached: true,
  });
  const timer = new AbortController();
  const failure = await Promise.race([
    new Promise<Failure | null>((resolve) => {
      child.once('error', () => {
        resolve({ reason: 'refused_to_start' });
      });
      child.once('exit', (code, signal) => {
        resolve(failureOf(code, signal, refusedCode));
      });
    }),
    setTimeout<Failure>(seconds * 1_000, { reason: 'timed_out' }, { signal: timer.signal }),
  ]);
  timer.abort();
  await endGroup(child.pid);
  return failure;
}

/** The signals by which the engine and the kernel end a process that may have no more memory. */
const memorySignals = ['SIGABRT', 'SIGTRAP', 'SIGKILL'];
/** The same as codes, from a shape that tells of a signal by 128 and its number. */
const memoryCodes = [134, 133, 137];
/** The end of the processor time. */
const timeSignal = 'SIGXCPU';
const timeCode = 152;

function failureOf(
  code: number | null,
  signal: string | null,
  refusedCode: number | undefined,
): Failure | null {
  if (code === 0) return null;
  if (signal !== null) {
    let reason: FailedRun = 'crashed';
    if (signal === timeSignal) reason = 'timed_out';
    else if (memorySignals.includes(signal)) reason = 'memory';
    return { reason, signal };
  }
  const exitCode = code ?? 0;
  let reason: FailedRun = 'crashed';
  if (exitCode === refusedCode) reason = 'refused_to_start';
  else if (exitCode === timeCode) reason = 'timed_out';
  else if (memoryCodes.includes(exitCode)) reason = 'memory';
  return { reason, exitCode };
}

/**
 * Kills what is left of the group and waits until it is gone. A jailed child is not of the
 * group: the kernel kills it when nsjail, its parent, dies.
 */
async function endGroup(pid: number | undefined): Promise<void> {
  // Without a number nothing was started; and -1, or 0, would be every process of the user.
  if (pid === undefined || pid <= 1) return;
  const last = performance.now() + endingMs;
  while (performance.now() < last) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ESRCH') return;
      break;
    }
    if (!runs(pid)) return;
    await setTimeout(5);
  }
  throw new Error('sandbox.not_ended');
}

/**
 * Whether a process of the group still runs. One that has ended, and that the first process of
 * the machine has not yet cleared away, is there for the kernel and does nothing any more.
 */
function runs(group: number): boolean {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const stat = statOf(name);
    // After the name, which may hold any sign: the state, the parent, the group.
    const [state, , found] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(found) === group && state !== 'Z' && state !== 'X') return true;
  }
  return false;
}

function statOf(name: string): string {
  try {
    return readFileSync(`/proc/${name}/stat`, 'latin1');
  } catch {
    // It ended since the list was read.
    return '';
  }
}

/** Looks at the answer without opening it: it can be a pipe or a link in place of a file. */
async function answerFault(output: string, { answerBytes }: Limits): Promise<Failure | null> {
  try {
    const found = await lstat(join(output, names.answer));
    if (!found.isFile()) return { reason: 'answer_malformed' };
    return found.size > answerBytes ? { reason: 'answer_too_large' } : null;
  } catch {
    return { reason: 'no_answer' };
  }
}

/** The received file first: whatever a child did to its output, that is gone. */
async function remove(folder: string): Promise<void> {
  try {
    if (!(await isThere(folder))) return;
    await chmod(folder, 0o700);
    const input = join(folder, 'in');
    if (await isThere(input)) await removeTree(input, folder);
    await removeTree(folder, folder);
    await rmdir(folder);
  } catch {
    // The file of a firm may still be there: this is no outcome of a run.
    throw new Error('sandbox.not_removed');
  }
}

/**
 * Removes a directory of the run, or all that is in the run's own, and follows no link. A child can make directories in
 * each other until no path reaches the deepest: each is therefore moved up into the directory
 * of the run before it is opened, so that no path is longer than two names below that.
 */
async function removeTree(top: string, folder: string): Promise<void> {
  // The rights that we, or the child, took away.
  await chmod(top, 0o700);
  const waiting = [top];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    // Names as bytes: the ones that a child gives need be no text.
    for (const found of await readdir(path, { withFileTypes: true, encoding: 'buffer' })) {
      const inside = Buffer.concat([Buffer.from(`${path}/`), found.name]);
      if (!found.isDirectory()) {
        await unlink(inside);
        continue;
      }
      const moved = join(folder, randomUUID());
      await chmod(inside, 0o700);
      await rename(inside, moved);
      waiting.push(moved);
    }
    if (path !== folder) await rmdir(path);
  }
}

const isThere = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );
