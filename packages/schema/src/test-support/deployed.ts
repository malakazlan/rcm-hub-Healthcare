import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../../../..');
const cli = process.env.CONTAINER_CLI ?? 'docker';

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

/** Runs the program of the containers and returns how it ended, whatever that was. */
export function attempted(args: string[], input?: string): Ended {
  const { status, stdout, stderr, error } = spawnSync(cli, args, {
    encoding: 'utf8',
    input,
    maxBuffer: 1024 ** 3,
  });
  if (error) throw new Error('this test needs containers: start Docker', { cause: error });
  return { status: status ?? -1, stdout, stderr };
}

export function run(args: string[], input?: string): string {
  const { status, stdout, stderr } = attempted(args, input);
  if (status !== 0) throw new Error(`${args.slice(0, 2).join(' ')} failed: ${stderr.trim()}`);
  return stdout;
}

/** What this process made: only this is ever removed. */
const made: { kind: 'container' | 'volume' | 'network'; name: string }[] = [];
const folders: string[] = [];
const madeName = (kind: (typeof made)[number]['kind'], what: string): string => {
  const name = `rcm-dep-${what}-${randomBytes(6).toString('hex')}`;
  made.push({ kind, name });
  return name;
};

/** Containers first: a volume and a network that are in use cannot be removed. */
export function removeAll(): void {
  for (const kind of ['container', 'volume', 'network'] as const) {
    const names = made.filter((one) => one.kind === kind).map(({ name }) => name);
    if (names.length === 0) continue;
    const force = kind === 'network' ? [] : ['--force'];
    attempted([kind, 'rm', ...force, ...(kind === 'container' ? ['--volumes'] : []), ...names]);
  }
  made.length = 0;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
}
process.once('exit', removeAll);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

export function makeVolume(what: string): string {
  const name = madeName('volume', what);
  run(['volume', 'create', name]);
  return name;
}

export function makeNetwork(): string {
  const name = madeName('network', 'net');
  run(['network', 'create', name]);
  return name;
}

export function makeFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-dep-'));
  folders.push(folder);
  return folder;
}

/** Writes the build context as a deployment does, and returns its folder. */
export function buildContext(): string {
  const context = makeFolder();
  const { status, stderr } = spawnSync(
    process.execPath,
    [join(root, 'tools/deploy/main.ts'), 'database', context],
    { cwd: root, encoding: 'utf8' },
  );
  if (status !== 0) throw new Error(`the build context was not made: ${stderr.trim()}`);
  return context;
}

/** Builds the image, without a network, and returns its identifier. */
export function buildImage(context: string): string {
  const written = join(makeFolder(), 'image');
  run([
    'build',
    '--progress=plain',
    '--network=none',
    '--tag=rcm-dep-database:test',
    `--iidfile=${written}`,
    context,
  ]);
  return readFileSync(written, 'utf8').trim();
}

/** Starts a container that stays and returns its name. */
export function start(
  what: string,
  options: string[],
  image: string,
  ...command: string[]
): string {
  const name = madeName('container', what);
  run(['run', '--detach', `--name=${name}`, ...options, image, ...command]);
  return name;
}

/** Runs one command in a container of its own, which is removed when it ends. */
export function once(options: string[], image: string, command: string[], input?: string): Ended {
  const name = madeName('container', 'once');
  return attempted(
    ['run', '--rm', '--interactive', `--name=${name}`, ...options, image, ...command],
    input,
  );
}

/** Both streams of a container: what it logged. */
export function logOf(name: string): string {
  const { stdout, stderr } = attempted(['logs', name]);
  return stdout + stderr;
}

export async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${String(seconds)} s`);
    await new Promise((resolved) => setTimeout(resolved, 200));
  }
}
