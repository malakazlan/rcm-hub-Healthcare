import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename } from 'node:path';

/** How a program of the containers ended. */
export interface Ended {
  status: number;
  stdout: string;
  stderr: string;
}

/** A program that runs beside this process, as far as its end by force. */
export interface Program {
  kill: (signal: 'SIGKILL') => unknown;
}

/**
 * What one suite makes. The name of each object ends in its own random part, and by that it
 * is found and removed: a program that is cut off leaves no other trace of what it asked for.
 */
export interface Made {
  cli: string;
  /** The random part, which no other suite has, in this process or in another. */
  id: string;
  /** Whether something was made since the last removal. */
  isOpen: boolean;
  /** The programs that run beside this process and can still ask for a container. */
  programs: Set<Program>;
  folders: string[];
}

/** Containers first: what is in use cannot be removed. */
const kinds = [
  { kind: 'container', all: ['--all'], format: '{{.Names}}', how: ['--force', '--volumes'] },
  { kind: 'volume', all: [], format: '{{.Name}}', how: ['--force'] },
  { kind: 'network', all: [], format: '{{.Name}}', how: [] },
  {
    kind: 'image',
    all: ['--digests'],
    // One that was pulled by its digest has no tag.
    format: '{{.Repository}}{{if eq .Tag "<none>"}}@{{.Digest}}{{else}}:{{.Tag}}{{end}}',
    how: ['--force'],
  },
] as const;

/**
 * The images of these suites alone. Docker reads the size of each one that it lists: 400 of
 * them took it 15 seconds, and each sweep asks again. A star stands for one part of a name,
 * so each depth has its own pattern: up to three parts before the one that holds the random
 * part, as with a registry and its folders, and up to two after it.
 */
const ownImages = (ids: string[]): string[] =>
  ids.flatMap((id) =>
    ['', '*/', '*/*/', '*/*/*/'].flatMap((before) =>
      ['', '/*', '/*/*'].map((after) => `--filter=reference=${before}*-${id}*${after}`),
    ),
  );

/**
 * What is still there this long after the first sweep stays. The first one tries all there is,
 * and has no such limit: Docker removes one image after another, and twenty of them were seen
 * to take longer than this on a busy machine. Each program that it runs has its own.
 */
const secondsToSweep = 30;
const betweenSweeps = 250;
/** One question of a sweep: a program that takes longer will not answer. */
const secondsToAsk = 60;
/**
 * A container was seen to appear up to a second after the program that asked for it had
 * been cut off, on a machine with five times the work it can do. After an interruption
 * nothing may have appeared for this long, in milliseconds.
 */
export const quietAfterInterruption = 5000;
/** A program that is cut off waits for nothing; one that fails this often will not answer. */
const failuresToGiveUp = 3;

/** All that this process made, kept after its removal: some of it can appear after that. */
const all = new Set<Made>();

export function made(cli: string): Made {
  const one: Made = {
    cli,
    id: randomBytes(6).toString('hex'),
    isOpen: false,
    programs: new Set(),
    folders: [],
  };
  all.add(one);
  return one;
}

/** Takes back `made`, for a program that did not start and was not cut off. */
export function forget(one: Made): void {
  all.delete(one);
}

// A stop signal and a runner that is gone end in this event too: see `index.ts`.
process.once('exit', (code) => {
  const wasInterrupted = code !== 0;
  const mine = [...all].filter((one) => one.isOpen || wasInterrupted);
  for (const { programs } of mine) for (const program of programs) program.kill('SIGKILL');
  try {
    remove(mine, wasInterrupted ? quietAfterInterruption : 0);
  } catch (error) {
    // Thrown from here after a stop signal, it goes to the test runner in this process, which
    // takes it for a failure of a test: the end is called off, and the process stays.
    process.exitCode = 1;
    // eslint-disable-next-line rcm/log-calls -- what a clean-up left, for whoever ran the tests
    console.error((error as Error).message);
  }
});

/** In seconds, for one program: a build on a busy machine takes less than half of it. */
const secondsToAnswer = 300;

/**
 * Runs a program to its end, which has a limit: this process does nothing while it waits, not
 * even hear a signal. A program that does not end is ended by force, and that is a failure.
 */
export function runToEnd(
  file: string,
  args: string[],
  options: { input?: string | Buffer | undefined; cwd?: string; env?: NodeJS.ProcessEnv } = {},
  seconds = secondsToAnswer,
): SpawnSyncReturns<string> {
  const ended = spawnSync(file, args, {
    ...options,
    encoding: 'utf8',
    maxBuffer: 1024 ** 3,
    timeout: seconds * 1000,
    killSignal: 'SIGKILL',
  });
  if (ended.error && 'code' in ended.error && ended.error.code === 'ETIMEDOUT') {
    const words = [basename(file), ...args.filter((word) => !word.startsWith('-')).slice(0, 2)];
    throw new Error(
      `${words.join(' ')} did not end within ${String(seconds)} s, and was ended by force`,
    );
  }
  return ended;
}

/** Runs a program of the containers and returns how it ended, whatever that was. */
export function attempted(cli: string, args: string[], input?: string, seconds?: number): Ended {
  const { status, stdout, stderr, error } = runToEnd(cli, args, { input }, seconds);
  if (error) throw new Error('this test needs containers: start Docker', { cause: error });
  return { status: status ?? -1, stdout, stderr };
}

/** Whether a program was ended by a signal: by the system, or by itself when it heard one. */
export const wasCutOff = (status: number | null): boolean =>
  status === null || status < 0 || status > 128;

/** Removes all that these suites made, and all that appears of it until it has been quiet. */
export function remove(suites: Made[], quiet = 0, seconds = secondsToSweep): void {
  try {
    for (const cli of new Set(suites.map((one) => one.cli))) {
      const ids = suites.filter((one) => one.cli === cli).map(({ id }) => id);
      sweepUntilQuiet(cli, ids, quiet, seconds);
    }
    for (const one of suites) one.isOpen = false;
  } finally {
    for (const { folders } of suites) {
      for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
    }
  }
}

/** Sweeps until two sweeps in a row, and all of the quiet time, found nothing. */
function sweepUntilQuiet(cli: string, ids: string[], quiet: number, seconds: number): void {
  let deadline = Infinity;
  let quietSince = Date.now();
  let nothing = 0;
  let failures = 0;
  for (;;) {
    // What a sweep found may be gone at its end: only a later one can say that it stayed.
    const isOver = Date.now() > deadline;
    const { names, failure, wasCut } = sweep(cli, ids);
    if (deadline === Infinity) deadline = Date.now() + seconds * 1000;
    const isClear = names.length === 0 && failure === undefined;
    if (isClear) {
      nothing += 1;
      if (nothing > 1 && Date.now() - quietSince >= quiet) return;
    } else {
      nothing = 0;
      quietSince = Date.now();
    }
    failures = failure === undefined || wasCut ? 0 : failures + 1;
    if (failures === failuresToGiveUp || (isOver && !isClear)) {
      throw new Error(`not all was removed: ${failure ?? names.join(' ')}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, betweenSweeps);
  }
}

/** Removes what is there now. What is in use for a moment longer is there at the next sweep. */
function sweep(
  cli: string,
  ids: string[],
): { names: string[]; failure?: string; wasCut?: boolean } {
  const names: string[] = [];
  for (const { kind, all: every, format, how } of kinds) {
    const only = kind === 'image' ? ownImages(ids) : [];
    const { status, stdout, stderr } = attempted(
      cli,
      [kind, 'ls', ...every, ...only, `--format=${format}`],
      undefined,
      secondsToAsk,
    );
    // A signal that comes to every process of this run cuts this program off as well.
    if (status !== 0) return { names, failure: stderr.trim(), wasCut: wasCutOff(status) };
    const found = stdout.split('\n').filter((name) => ids.some((id) => name.includes(`-${id}`)));
    if (found.length > 0) attempted(cli, [kind, 'rm', ...how, ...found], undefined, secondsToAsk);
    names.push(...found);
  }
  return { names };
}
