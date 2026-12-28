import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { secondsToLive, until, type Containers, type Ended } from './deployed.ts';
import { image as postgres } from './image.ts';

const root = resolve(import.meta.dirname, '../../..');
const { registry: pinned } = JSON.parse(
  readFileSync(join(root, 'deploy/test-registry/pins.json'), 'utf8'),
) as { registry: { image: string } };

/** A registry on a port of this computer, which takes the one token made for it. */
/** In seconds: a whole publish to the test's registry, on a busy machine, takes far less. */
const secondsToPublish = 600;

/** In seconds: one question to git or to the test's registry. */
const secondsToAsk = 60;

export interface Registry {
  container: string;
  address: string;
  user: string;
  token: string;
  /** The tags of a repository in it: none when it has no such repository. */
  tagsOf: (repository: string) => Promise<string[]>;
  stop: () => void;
  /** Starts it again at the same address, with all that it held. */
  start: () => Promise<void>;
}

/** A port that nobody listens at. One that Docker chooses is another after each start. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/**
 * The line of the registry's list of users. It takes bcrypt alone, which the C library of
 * the PostgreSQL image can make.
 */
function userLine(suite: Containers, user: string, token: string): string {
  const signs = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  // 16 bytes of salt are 21 signs and two bits, which the last sign holds.
  const salt = [...randomBytes(22)]
    .map((byte, at) => signs[at < 21 ? byte % 64 : (byte % 4) * 16])
    .join('');
  const { status, stdout, stderr } = suite.once(
    ['--network=none'],
    postgres,
    ['perl', '-e', 'print crypt(<STDIN>, $ARGV[0])', `$2b$04$${salt}`],
    token,
  );
  if (status !== 0 || !stdout.startsWith('$2b$')) throw new Error(`no list of users: ${stderr}`);
  return `${user}:${stdout}\n`;
}

export async function startRegistry(suite: Containers): Promise<Registry> {
  const user = 'publisher';
  const token = randomBytes(24).toString('base64url');
  const users = suite.makeFolder();
  writeFileSync(join(users, 'htpasswd'), userLine(suite, user, token));
  const address = `127.0.0.1:${String(await freePort())}`;
  const container = suite.madeName('registry');
  const authorization = `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
  const ask = (path: string): Promise<Response> =>
    fetch(`http://${address}${path}`, {
      headers: { authorization },
      signal: AbortSignal.timeout(secondsToAsk * 1000),
    });
  const answers = (): Promise<void> =>
    until('the registry answers', 30, () =>
      ask('/v2/').then(
        ({ ok }) => ok,
        () => false,
      ),
    );

  suite.run([
    ...['run', '--detach', `--name=${container}`, `--publish=${address}:5000`],
    `--volume=${users}:/users:ro`,
    '--env=REGISTRY_AUTH_HTPASSWD_REALM=a registry of a test',
    '--env=REGISTRY_AUTH_HTPASSWD_PATH=/users/htpasswd',
    ...['--entrypoint=timeout', pinned.image, '-k', '30', String(secondsToLive)],
    ...['registry', 'serve', '/etc/distribution/config.yml'],
  ]);
  await answers();
  return {
    container,
    address,
    user,
    token,
    tagsOf: async (repository) => {
      const { tags } = (await (await ask(`/v2/${repository}/tags/list`)).json()) as {
        tags?: string[] | null;
      };
      return tags ?? [];
    },
    stop: () => {
      suite.run(['stop', '-t', '5', container]);
    },
    start: async () => {
      suite.run(['start', container]);
      await answers();
    },
  };
}

export interface CommittedCopy {
  folder: string;
  commit: string;
  git: (...args: string[]) => string;
}

/** The tree in work as one commit of a repository of its own: what is published is a commit. */
export function committedCopy(suite: Containers): CommittedCopy {
  const folder = suite.makeFolder();
  const listed = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  for (const path of execFileSync('git', listed, {
    cwd: root,
    encoding: 'utf8',
    timeout: secondsToAsk * 1000,
  }).split('\0')) {
    if (path === '' || !existsSync(join(root, path))) continue;
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    cpSync(join(root, path), join(folder, path));
  }
  // Without the caller's git settings.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  const env = {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: folder,
      env,
      encoding: 'utf8',
      timeout: secondsToAsk * 1000,
    }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('add', '--all');
  git(
    ...['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'],
    ...['commit', '--quiet', '--message', 'Base'],
  );
  return { folder, commit: git('rev-parse', 'HEAD'), git };
}

/**
 * Runs the publishing command of a copy, as the pipeline does, and returns how it ended. The
 * images it leaves go with the suite when the prefix of their names holds one of its own.
 */
export async function publish(
  suite: Containers,
  copy: CommittedCopy,
  settings: NodeJS.ProcessEnv,
): Promise<Ended> {
  // Docker makes a random identifier in a new folder of its settings, and finds the copy of an
  // earlier build context by it and by the name of the context. With the same identifier in
  // every run it brings that copy up to date, where it would leave one more in its cache.
  const buildx = suite.makeFolder();
  writeFileSync(join(buildx, '.buildNodeID'), 'rcm-tests');
  const program = spawn(process.execPath, ['tools/deploy/publish.ts'], {
    cwd: copy.folder,
    env: { ...process.env, TMPDIR: suite.makeFolder(), BUILDX_CONFIG: buildx, ...settings },
    stdio: ['ignore', 'pipe', 'pipe'],
    // With the programs it runs it is a group of its own, which is ended as one.
    detached: true,
  });
  const group = {
    kill: (signal: NodeJS.Signals): void => {
      try {
        if (program.pid !== undefined) process.kill(-program.pid, signal);
      } catch {
        // All of it has ended.
      }
    },
  };
  suite.programs.add(group);
  let stdout = '';
  let stderr = '';
  program.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
  program.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
  // A publish that does not end is ended by force, and that is a failure of the test.
  const limit = setTimeout(() => {
    stderr += `\npublish did not end within ${String(secondsToPublish)} s, and was ended by force`;
    group.kill('SIGKILL');
  }, secondsToPublish * 1000);
  const [status] = (await once(program, 'close')) as [number | null];
  clearTimeout(limit);
  suite.programs.delete(group);
  return { status: status ?? -1, stdout, stderr };
}
