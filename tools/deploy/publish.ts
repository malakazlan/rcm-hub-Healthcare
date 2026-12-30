import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeContext } from './context.ts';
import { digestOf, isThisBuild } from './digest.ts';
import { readAgain, reasonAtRegistry } from './registry.ts';

/**
 * `pnpm deploy:publish` builds the two images from the commit, pushes them to the registry
 * under that commit alone, and prints the digest the registry holds each by. A deployment
 * names a digest, so there is no tag that moves.
 */
const root = resolve(import.meta.dirname, '../..');
const images = ['database', 'application'];

const word = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const label = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
/** What each variable must be, in words and as a pattern. */
const forms = {
  // A port is for the registry of a test, on this computer.
  RCM_REGISTRY: [
    'a host, without a scheme',
    `${label}(?:\\.${label})+|(?:127\\.0\\.0\\.1|localhost):\\d{1,5}`,
  ],
  RCM_IMAGE_PREFIX: ['<owner>/<repository> in small letters', `${word}/${word}`],
  RCM_COMMIT: ['40 hexadecimal characters', '[0-9a-f]{40}'],
  RCM_REGISTRY_USER: ['the name of a user', '\\w[\\w.-]*(?:\\[bot\\])?'],
  RCM_REGISTRY_TOKEN: ['a token without a space', '[\\x21-\\x7e]+'],
} as const;
type Settings = Record<keyof typeof forms, string>;

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stop.abort();
  });
}

const say = (line: string): void => {
  console.error(`publish: ${line.replaceAll(/\s+/g, ' ').trim()}`);
};

/** A tree that is not the commit, which is another end than a step that failed. */
class NotTheCommit extends Error {}

/** Refuses a tree that is not exactly the commit. */
function refuseOtherTree(commit: string): void {
  const git = (...args: string[]): string => {
    const { status, stdout, stderr, error } = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1024 ** 3,
    });
    // A computer that cannot say it, and not a tree that is another.
    if (error) throw new Error('git is not on this computer', { cause: error });
    if (status !== 0) {
      const why = /^fatal: .*$/m.exec(stderr)?.[0] ?? 'it gave no reason';
      throw new NotTheCommit(`git could not say what the working tree is: ${why}`);
    }
    return stdout;
  };
  if (git('rev-parse', 'HEAD').trim() !== commit) {
    throw new NotTheCommit(`the working tree is of another commit than ${commit}`);
  }
  const status = ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'];
  const [first = ''] = git(...status).split('\0');
  // Two letters that say what was done, a space, and the path.
  if (first !== '') throw new NotTheCommit(`${first.slice(3)} is not as it was committed`);
}

/** A build knows no token, so its own last word is told. */
const reasonOfBuild = (printed: string): string =>
  /^ERROR: (.*)$/m.exec(printed)?.[1] ?? 'Docker gave no reason';

const execute = promisify(execFile);
const messageOf = (error: unknown): string => (error as Error).message;

/** Publishes both images and returns their names by digest. */
async function publish(settings: Settings, folder: string): Promise<string[]> {
  const { RCM_REGISTRY: registry, RCM_IMAGE_PREFIX: prefix, RCM_COMMIT: commit } = settings;
  // Docker reads no login of this computer, and leaves its own in no other place: with a
  // registry in the file it does not look for a helper that keeps passwords.
  const config = join(folder, 'docker');
  mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ auths: { [registry]: {} } }));
  const env = { ...process.env, DOCKER_CONFIG: config };

  /** Runs Docker and returns what it printed; where it fails, what `failed` gives or throws. */
  async function docker<T>(
    args: string[],
    failed: (printed: string) => T,
    input = '',
  ): Promise<string | T> {
    const running = execute('docker', args, { env, signal: stop.signal, maxBuffer: 1024 ** 3 });
    // One that ends before it has read its input is a failure of its own.
    running.child.stdin?.on('error', () => undefined).end(input);
    return running.then(
      ({ stdout }) => stdout.trim(),
      // The error holds all that Docker printed, and goes no further than here.
      (error: unknown) => failed((error as { stderr?: string }).stderr ?? ''),
    );
  }
  const tags = images.map((name) => `${registry}/${prefix}/${name}:${commit}`);
  const atRegistry = (printed: string): string =>
    reasonAtRegistry(printed, settings.RCM_REGISTRY_TOKEN, tags);
  const failure =
    (what: string, reason = atRegistry) =>
    (printed: string): never => {
      throw new Error(`${what} failed: ${reason(printed)}`);
    };
  const inspect = ['buildx', 'imagetools', 'inspect'];
  /** What the registry holds under a tag, as JSON. This form every version of the program knows. */
  const heldBy = <T>(tag: string, failed: (printed: string) => T): Promise<string | T> =>
    docker([...inspect, '--format={{json .Manifest}}', tag], failed);

  for (const name of images) {
    try {
      await writeContext(name, join(folder, name));
    } catch (error) {
      throw new Error(`the build context of ${name} was not made: ${messageOf(error)}`, {
        cause: error,
      });
    }
  }
  // They took a while, and are copies of the tree: it is still the commit, or they are not.
  refuseOtherTree(commit);

  const built: { name: string; image: string; tag: string; id: string }[] = [];
  for (const name of images) {
    const image = `${registry}/${prefix}/${name}`;
    const tag = `${image}:${commit}`;
    const id = await docker(
      [
        ...['build', '--quiet', '--network=none'],
        // The digest is that of the image itself: no list with a statement beside it.
        ...['--provenance=false', '--sbom=false'],
        `--build-arg=BUILD=${commit}`,
        `--label=org.opencontainers.image.revision=${commit}`,
        `--label=org.opencontainers.image.source=https://github.com/${prefix}`,
        `--tag=${tag}`,
        join(folder, name),
      ],
      failure(`the build of ${name}`, reasonOfBuild),
    );
    built.push({ name, image, tag, id });
  }

  try {
    await docker(
      ['login', `--username=${settings.RCM_REGISTRY_USER}`, '--password-stdin', registry],
      failure('the login at the registry'),
      settings.RCM_REGISTRY_TOKEN,
    );
    // The tag of a commit is written once. Both are looked at before either is pushed.
    const there = new Map<string, string>();
    for (const { name, image, tag, id } of built) {
      const what = `asking the registry for ${name}`;
      const held = await heldBy(tag, (printed) =>
        printed.includes(`ERROR: ${tag}: not found`) ? null : failure(what)(printed),
      );
      if (held === null) continue;
      const { digest } = JSON.parse(held) as { digest: string };
      const manifest = await docker([...inspect, '--raw', `${image}@${digest}`], failure(what));
      if (!isThisBuild(id, digest, manifest)) {
        throw new Error(`${name}: this commit already has images of another content`);
      }
      there.set(name, digest);
    }

    const published: string[] = [];
    for (const { name, image, tag } of built) {
      let digest = there.get(name) ?? null;
      if (digest === null) {
        const pushed = await docker(['push', tag], failure(`the push of ${name}`));
        const unread = failure(`reading the digest of ${name}`);
        // It was pushed a moment ago, and a registry may not show it at once.
        const held = await readAgain(() => heldBy(tag, unread), stop.signal, say);
        digest = digestOf(pushed, held);
      } else say(`${name} of this commit is there already`);
      if (digest === null) {
        throw new Error(`the registry holds another image under the name of ${name}`);
      }
      published.push(`${image}@${digest}`);
    }
    return published;
  } finally {
    // Its folder goes in any case.
    await execute('docker', ['logout', registry], { env }).catch(() => undefined);
  }
}

const settings = Object.fromEntries(
  Object.keys(forms).map((name) => [name, process.env[name] ?? '']),
) as Settings;
// Every program that is started from here on gets the environment without it.
delete process.env.RCM_REGISTRY_TOKEN;

const wrong = Object.entries(forms)
  .filter(([name, [, form]]) => !new RegExp(`^(?:${form})$`).test(settings[name as keyof Settings]))
  .map(([name, [words]]) => `${name} must be ${words}`);
if (process.argv.length > 2) wrong.push('it takes no words, only its variables');

if (wrong.length > 0) {
  wrong.forEach(say);
  process.exitCode = 2;
} else {
  let folder: string | null = null;
  try {
    refuseOtherTree(settings.RCM_COMMIT);
    folder = mkdtempSync(join(tmpdir(), 'rcm-publish-'));
    const published = await publish(settings, folder);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined) {
      const lines = published.map((name) => `- \`${name}\`\n`).join('');
      appendFileSync(summary, `## Images of ${settings.RCM_COMMIT}\n\n${lines}`);
    }
    console.log(published.join('\n'));
  } catch (error) {
    say(stop.signal.aborted ? 'it was told to stop' : messageOf(error));
    process.exitCode = error instanceof NotTheCommit ? 1 : 3;
  } finally {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
  }
}
