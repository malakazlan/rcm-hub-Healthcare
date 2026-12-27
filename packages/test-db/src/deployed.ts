import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once as nextOf } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

export interface Ended {
  status: number;
  stdout: string;
  stderr: string;
}

/** How a container ended that was told to stop, how long that took, and all that it logged. */
export interface Stopped {
  status: number;
  seconds: number;
  log: string;
}

/** Runs the program of the containers and returns how it ended, whatever that was. */
function attempted(args: string[], input?: string): Ended {
  const { status, stdout, stderr, error } = spawnSync(cli, args, {
    encoding: 'utf8',
    input,
    maxBuffer: 1024 ** 3,
  });
  if (error) throw new Error('this test needs containers: start Docker', { cause: error });
  return { status: status ?? -1, stdout, stderr };
}

function run(args: string[], input?: string): string {
  const { status, stdout, stderr } = attempted(args, input);
  if (status !== 0) throw new Error(`${args.slice(0, 2).join(' ')} failed: ${stderr.trim()}`);
  return stdout;
}

/** Whether a removal ended well: it was done, or there was nothing under the names left. */
function isGone({ status, stderr }: Ended): boolean {
  const said = stderr.split('\n').filter((line) => line !== '');
  return status === 0 || (said.length > 0 && said.every((line) => /no such|not found/i.test(line)));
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
  attempted: (args: string[], input?: string) => Ended;
  run: (args: string[], input?: string) => string;
  /** Takes a name that something else makes, so that it goes with the suite, and returns it. */
  owns: (kind: 'container' | 'image', name: string) => string;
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
  /** What this process made: only this is ever removed. */
  const made: { kind: 'container' | 'volume' | 'network' | 'image'; name: string }[] = [];
  const folders: string[] = [];
  const owns = (kind: (typeof made)[number]['kind'], name: string): string => {
    made.push({ kind, name });
    return name;
  };
  const madeName = (kind: (typeof made)[number]['kind'], what: string): string =>
    owns(kind, `${prefix}-${what}-${randomBytes(6).toString('hex')}`);

  /** Containers first: what is in use cannot be removed. */
  function removeAll(): void {
    for (const kind of ['container', 'volume', 'network', 'image'] as const) {
      const names = made.filter((one) => one.kind === kind).map(({ name }) => name);
      if (names.length === 0) continue;
      const force = kind === 'network' ? [] : ['--force'];
      const words = [
        kind,
        'rm',
        ...force,
        ...(kind === 'container' ? ['--volumes'] : []),
        ...names,
      ];
      // A signal that comes to every process of this run cuts the program off as well, and
      // what it left half done is in use for a moment: so it is told again.
      for (let tries = 0; tries < 20 && !isGone(attempted(words)); tries += 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
    made.length = 0;
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  }
  // A stop signal and a runner that is gone end in this event too: see `index.ts`.
  process.once('exit', removeAll);

  function makeVolume(what: string): string {
    const name = madeName('volume', what);
    run(['volume', 'create', name]);
    return name;
  }

  function makeNetwork(): string {
    const name = madeName('network', 'net');
    run(['network', 'create', name]);
    return name;
  }

  function makeFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), `${prefix}-`));
    folders.push(folder);
    return folder;
  }

  /** Writes the build context as a deployment does, but from a tree in work, and returns its folder. */
  function buildContext(name: string): string {
    const context = makeFolder();
    const { status, stderr } = spawnSync(
      process.execPath,
      [join(root, 'tools/deploy/main.ts'), name, context, '--uncommitted'],
      { cwd: root, encoding: 'utf8' },
    );
    if (status !== 0) throw new Error(`the build context was not made: ${stderr.trim()}`);
    return context;
  }

  /**
   * Builds the image, without a network, and returns its identifier. Its name is of this
   * suite alone: a second build under the same name would take the first away while it runs.
   */
  function buildImage(name: string, context: string, ...options: string[]): string {
    const written = join(makeFolder(), 'image');
    run([
      'build',
      '--progress=plain',
      '--network=none',
      `--tag=${madeName('image', name)}`,
      `--iidfile=${written}`,
      ...options,
      context,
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
    const name = madeName('container', what);
    run(['run', '--detach', `--name=${name}`, ...options, ...limited(image, words)]);
    return name;
  }

  /** Runs one command in a container of its own, which is removed when it ends. */
  function once(options: string[], image: string, command: string[], input?: string): Ended {
    const name = madeName('container', 'once');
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
    const name = madeName('container', what);
    const words = ['run', '--rm', `--name=${name}`, ...options, image, ...command];
    const program = spawn(cli, words, { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const stream of [program.stdout, program.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => (log += text));
    }
    // It ends as the container does.
    const isOver = (): boolean => program.exitCode !== null;
    const ended = nextOf(program, 'close').then(([status]) => Number(status ?? -1));
    const tooSoon = ended.then((status) => {
      throw new Error(`${what} ended by itself with ${String(status)}: ${log.trim()}`);
    });
    tooSoon.catch(() => undefined);
    const isThere = (): boolean => attempted(['container', 'inspect', name]).status === 0;
    try {
      await until(`${what} is there`, 30, () => isOver() || isThere());
      await Promise.race([tooSoon, isOver() ? tooSoon : work(name)]);
      const began = Date.now();
      run(['stop', '-t', '30', name]);
      const seconds = (Date.now() - began) / 1000;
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
    attempted,
    run,
    owns,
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
