import { spawn, type ChildProcess } from 'node:child_process';
import { once as nextOf } from 'node:events';
import { mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  attempted as programAttempted,
  made as newlyMade,
  remove,
  runToEnd,
  type Ended,
  type Program,
} from './removal.ts';

export type { Ended } from './removal.ts';

const root = resolve(import.meta.dirname, '../../..');
const cli = process.env.CONTAINER_CLI ?? 'docker';

/**
 * A process that is ended by force cannot remove its containers. Each therefore ends itself
 * after this time, in seconds, which no test file comes near.
 */
export const secondsToLive = 900;

/** Where the parts of a deployment stand inside its containers. */
export const inside = {
  socket: '/run/rcm/socket',
  certificates: '/run/rcm/certificates',
  data: '/var/lib/postgresql',
};

/** How a container ended that was told to stop, how long that took, and all that it logged. */
export interface Stopped {
  status: number;
  seconds: number;
  log: string;
}

const attempted = (args: string[], input?: string): Ended => programAttempted(cli, args, input);

function run(args: string[], input?: string): string {
  const { status, stdout, stderr } = attempted(args, input);
  if (status !== 0) throw new Error(`${args.slice(0, 2).join(' ')} failed: ${stderr.trim()}`);
  return stdout;
}

export async function until(
  what: string,
  seconds: number,
  probe: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${String(seconds)} s`);
    await new Promise((resolved) => setTimeout(resolved, 200));
  }
}

/** Whether a program has ended, by itself or by a signal: then no event says it again. */
export const hasEnded = ({ exitCode, signalCode }: ChildProcess): boolean =>
  exitCode !== null || signalCode !== null;

/**
 * Waits for the end of a program, whenever that came, and returns its status, or null after a
 * signal. One that does not end in its time is ended by force, and that is a failure.
 */
export async function endOf(
  program: ChildProcess,
  what: string,
  seconds: number,
): Promise<number | null> {
  try {
    await until(`the end of ${what}`, seconds, () => hasEnded(program));
  } catch (error) {
    program.kill('SIGKILL');
    throw error;
  }
  return program.exitCode;
}

/** How the pooler of the database image runs, with volumes of its certificates and of the socket. */
export const poolerOptions = (network: string, certificates: string, socket: string): string[] => [
  '--user=pgbouncer',
  '--memory=128m',
  `--network=${network}`,
  '--publish=127.0.0.1::6432',
  `--volume=${socket}:${inside.socket}`,
  `--mount=type=volume,src=${certificates},dst=${inside.certificates}/pooler,volume-subpath=pooler,readonly`,
];

/** How the database of the same image runs. */
export const databaseOptions = (network: string, data: string, socket: string): string[] => [
  '--memory=1200m',
  `--network=${network}`,
  `--volume=${data}:${inside.data}`,
  `--volume=${socket}:${inside.socket}`,
];

/** The containers of one suite. What they are named begins with its prefix, and all of it goes. */
export interface Containers {
  /** Its random part: it is in every name, and by it all of the suite is found. */
  id: string;
  /**
   * A name for something that this suite makes by another way than the ones below: whatever
   * holds it in its own name goes with the suite.
   */
  madeName: (what: string) => string;
  attempted: (args: string[], input?: string) => Ended;
  run: (args: string[], input?: string) => string;
  /** The programs that are ended by force when the suite is interrupted. */
  programs: Set<Program>;
  makeVolume: (what: string) => string;
  makeNetwork: () => string;
  makeFolder: () => string;
  buildContext: (name: string) => string;
  buildImage: (name: string, context: string, ...options: string[]) => string;
  start: (what: string, options: string[], image: string, ...command: string[]) => string;
  once: (options: string[], image: string, command: string[], input?: string) => Ended;
  asDeployed: (
    what: string,
    options: string[],
    image: string,
    command: string[],
    work: (name: string) => Promise<void>,
  ) => Promise<Stopped>;
  logOf: (name: string) => string;
  exitOf: (name: string) => string;
  isHealthy: (name: string) => boolean;
  portOf: (name: string, port: number) => number;
  removeAll: () => void;
}

export function containers(prefix: string, limit = secondsToLive): Containers {
  /** What this suite made: only this is ever removed. */
  const made = newlyMade(cli);
  let count = 0;
  const madeName = (what: string): string => {
    made.isOpen = true;
    count += 1;
    return `${prefix}-${what}-${made.id}-${String(count)}`;
  };
  const removeAll = (): void => {
    remove([made]);
  };

  function makeVolume(what: string): string {
    const name = madeName(what);
    run(['volume', 'create', name]);
    return name;
  }

  function makeNetwork(): string {
    const name = madeName('net');
    run(['network', 'create', name]);
    return name;
  }

  function makeFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), `${prefix}-${made.id}-`));
    made.isOpen = true;
    made.folders.push(folder);
    return folder;
  }

  /** Writes the build context as a deployment does, but from a tree in work, and returns its folder. */
  function buildContext(name: string): string {
    const context = makeFolder();
    const { status, stderr } = runToEnd(
      process.execPath,
      [join(root, 'tools/deploy/main.ts'), name, context, '--uncommitted'],
      { cwd: root },
    );
    if (status !== 0) throw new Error(`the build context was not made: ${stderr.trim()}`);
    return context;
  }

  /**
   * Builds the image, without a network, and returns its identifier. Its name is of this
   * suite alone: a second build under the same name would take the first away while it runs.
   *
   * Docker keeps a copy of each context in its build cache, and finds the copy of an earlier
   * build by the last part of the path alone. A folder of a test is another one in every run,
   * and each would leave a copy that nothing finds again. So the context is given by a link
   * whose name is the same in every run: Docker brings the one copy up to date.
   */
  function buildImage(name: string, context: string, ...options: string[]): string {
    const folder = makeFolder();
    const written = join(folder, 'image');
    const linked = join(folder, `rcm-context-${name}`);
    // On Windows a junction, which needs no right that a user does not have.
    symlinkSync(resolve(context), linked, 'junction');
    run([
      'build',
      '--progress=plain',
      '--network=none',
      `--tag=${madeName(name)}`,
      `--iidfile=${written}`,
      ...options,
      linked,
    ]);
    return readFileSync(written, 'utf8').trim();
  }

  /**
   * The words that run a command of an image under the time limit. `timeout` passes a stop
   * signal on, once, and ends as the command does.
   */
  const limited = (image: string, command: string[]): string[] => [
    '--entrypoint=timeout',
    image,
    ...['--foreground', '--kill-after=30', String(limit)],
    ...command,
  ];

  /** Starts a container that stays, with the command of its image or this one, and returns its name. */
  function start(what: string, options: string[], image: string, ...command: string[]): string {
    const own = (): string[] =>
      JSON.parse(run(['image', 'inspect', '--format={{json .Config.Cmd}}', image])) as string[];
    const words = command.length === 0 ? own() : command;
    const name = madeName(what);
    run(['run', '--detach', `--name=${name}`, ...options, ...limited(image, words)]);
    return name;
  }

  /** Runs one command in a container of its own, which is removed when it ends. */
  function once(options: string[], image: string, command: string[], input?: string): Ended {
    const name = madeName('once');
    return attempted(
      ['run', '--rm', '--interactive', `--name=${name}`, ...options, ...limited(image, command)],
      input,
    );
  }

  /**
   * Runs a container as a deployment does: its command, or that of its image, is its first
   * process, which hears only the signals it listens for. So it has no time limit, and lives
   * for this one piece of work: then it is told to stop, and is gone however that went.
   */
  async function asDeployed(
    what: string,
    options: string[],
    image: string,
    command: string[],
    work: (name: string) => Promise<void>,
  ): Promise<Stopped> {
    const name = madeName(what);
    const words = ['run', '--rm', '--stop-timeout=30', `--name=${name}`, ...options, image];
    const program = spawn(cli, [...words, ...command], { stdio: ['ignore', 'pipe', 'pipe'] });
    made.programs.add(program);
    let log = '';
    for (const stream of [program.stdout, program.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => (log += text));
    }
    // It ends as the container does.
    const isOver = (): boolean => hasEnded(program);
    const ended = nextOf(program, 'close').then(([status]) => {
      made.programs.delete(program);
      return Number(status ?? -1);
    });
    const tooSoon = ended.then((status) => {
      throw new Error(`${what} ended by itself with ${String(status)}: ${log.trim()}`);
    });
    tooSoon.catch(() => undefined);
    const isThere = (): boolean => attempted(['container', 'inspect', name]).status === 0;
    try {
      await until(`${what} is there`, 30, () => isOver() || isThere());
      await Promise.race([tooSoon, isOver() ? tooSoon : work(name)]);
      const began = Date.now();
      run(['stop', name]);
      const seconds = (Date.now() - began) / 1000;
      await endOf(program, what, 60);
      return { status: await ended, seconds, log };
    } finally {
      attempted(['container', 'rm', '--force', '--volumes', name]);
    }
  }

  /** Both streams of a container: what it logged. */
  function logOf(name: string): string {
    const { stdout, stderr } = attempted(['logs', name]);
    return stdout + stderr;
  }

  const exitOf = (container: string): string =>
    run(['inspect', '--format={{.State.Status}} {{.State.ExitCode}}', container]).trim();
  const isHealthy = (container: string): boolean =>
    run(['inspect', '--format={{.State.Health.Status}}', container]).trim() === 'healthy';
  /** The port of this computer that a container is published at. */
  const portOf = (container: string, port: number): number =>
    Number(/:(\d+)\s*$/m.exec(run(['port', container, String(port)]))?.[1]);

  return {
    id: made.id,
    madeName,
    attempted,
    run,
    programs: made.programs,
    makeVolume,
    makeNetwork,
    makeFolder,
    buildContext,
    buildImage,
    start,
    once,
    asDeployed,
    logOf,
    exitOf,
    isHealthy,
    portOf,
    removeAll,
  };
}
