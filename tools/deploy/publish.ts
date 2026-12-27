import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeContext } from './context.ts';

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
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stop.abort();
  });
}

function told(code: number, lines: string[]): void {
  for (const line of lines) console.error(`publish: ${line.replaceAll(/\s+/g, ' ').trim()}`);
  process.exitCode = code;
}

/** What stands in the way of calling this tree the commit, if anything does. */
function notTheCommit(commit: string): string | null {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  if (git('rev-parse', 'HEAD').trim() !== commit) {
    return `the working tree is of another commit than ${commit}`;
  }
  const status = ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'];
  const [first = ''] = git(...status).split('\0');
  // Two letters that say what was done, a space, and the path.
  return first === '' ? null : `${first.slice(3)} is not as it was committed`;
}

/**
 * What is told of a failure at the registry. Nothing else that Docker printed is: a registry
 * may repeat in its answer what it was sent, the token included.
 */
const reasons =
  /unauthorized|denied|forbidden|connection refused|no such host|certificate|timeout/i;
const reasonAtRegistry = (printed: string): string =>
  reasons.exec(printed)?.[0].toLowerCase() ?? 'Docker gave no reason that is known';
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

  async function docker(
    what: string,
    reason: (printed: string) => string,
    args: string[],
    input = '',
  ): Promise<string> {
    const running = execute('docker', args, { env, signal: stop.signal, maxBuffer: 1024 ** 3 });
    // One that ends before it has read its input is a failure of its own.
    running.child.stdin?.on('error', () => undefined).end(input);
    const { stdout } = await running.catch((error: unknown) => {
      // The error itself holds all that Docker printed, and goes no further than here.
      const { stderr = '' } = error as { stderr?: string };
      throw new Error(`${what} failed: ${reason(stderr)}`);
    });
    return stdout.trim();
  }

  const built: { name: string; image: string; id: string }[] = [];
  for (const name of images) {
    const context = join(folder, name);
    try {
      await writeContext(name, context);
    } catch (error) {
      throw new Error(`the build context of ${name} was not made: ${messageOf(error)}`, {
        cause: error,
      });
    }
    const image = `${registry}/${prefix}/${name}`;
    const id = await docker(`the build of ${name}`, reasonOfBuild, [
      ...['build', '--quiet', '--network=none'],
      // The digest is that of the image itself: no list with a statement beside it.
      ...['--provenance=false', '--sbom=false'],
      `--build-arg=BUILD=${commit}`,
      `--label=org.opencontainers.image.revision=${commit}`,
      `--label=org.opencontainers.image.source=https://github.com/${prefix}`,
      `--tag=${image}:${commit}`,
      context,
    ]);
    built.push({ name, image, id });
  }

  try {
    const login = ['login', `--username=${settings.RCM_REGISTRY_USER}`, '--password-stdin'];
    await docker(
      'the login at the registry',
      reasonAtRegistry,
      [...login, registry],
      settings.RCM_REGISTRY_TOKEN,
    );
    const published: string[] = [];
    for (const { name, image, id } of built) {
      const tag = `${image}:${commit}`;
      await docker(`the push of ${name}`, reasonAtRegistry, ['push', tag]);
      // This asks the registry: what is on this computer has no part in the answer.
      const digest = await docker(`reading the digest of ${name}`, reasonAtRegistry, [
        ...['buildx', 'imagetools', 'inspect', '--format={{.Manifest.Digest}}', tag],
      ]);
      const byDigest = `${image}@${digest}`;
      // And this says by which digest the image was pushed that was built here.
      const pushed = await docker(`looking at the image of ${name}`, reasonAtRegistry, [
        ...['image', 'inspect', '--format={{json .RepoDigests}}', id],
      ]);
      if (!(JSON.parse(pushed) as string[]).includes(byDigest)) {
        throw new Error(`the registry holds another image under the name of ${name}`);
      }
      published.push(byDigest);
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
const difference = wrong.length > 0 ? null : notTheCommit(settings.RCM_COMMIT);

if (wrong.length > 0) told(2, wrong);
else if (difference !== null) told(1, [difference]);
else {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-publish-'));
  try {
    const published = await publish(settings, folder);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined) {
      const lines = published.map((name) => `- \`${name}\`\n`).join('');
      appendFileSync(summary, `## Images of ${settings.RCM_COMMIT}\n\n${lines}`);
    }
    console.log(published.join('\n'));
  } catch (error) {
    told(3, [stop.signal.aborted ? 'it was told to stop' : messageOf(error)]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
