import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  committedCopy,
  containers,
  publish,
  startRegistry,
  until,
  type CommittedCopy,
  type Ended,
  type Registry,
} from '@rcm/test-db';
import type { Call, Settings } from './test-support/recorded.ts';

const suite = containers('rcm-pub');
const { attempted, madeName, makeFolder, once, portOf, removeAll, run, start } = suite;
const names = ['database', 'application'] as const;
/** The start of the names of some images, which go with the suite. */
const newPrefix = (): string => `own/${madeName('repository')}`;
const mainPrefix = newPrefix();

let registry: Registry;
let copy: CommittedCopy;

/** One run of the command, with all that it called and all that it wrote. */
interface Published extends Ended {
  calls: Call[];
  summary: string;
  /** What stands in the home folder and in the folder for temporary files when it has ended. */
  left: string[];
  /** Whether a helper that keeps credentials of this computer was asked for anything. */
  askedHelper: boolean;
  /** How each line that the test had run beside a call ended. */
  hooked: (number | null)[];
}

async function published({
  prefix = mainPrefix,
  of = copy,
  hook,
  token = registry.token,
}: {
  prefix?: string;
  of?: CommittedCopy;
  hook?: Settings['hook'];
  token?: string;
} = {}): Promise<Published> {
  const folder = makeFolder();
  const at = (name: string): string => join(folder, name);
  for (const name of ['programs', 'helpers', 'home', 'temporary']) mkdirSync(at(name));
  const program = (name: string, lines: string): void => {
    writeFileSync(at(name), `#!/bin/sh\n${lines}\n`);
    chmodSync(at(name), 0o755);
  };
  const recorder = join(import.meta.dirname, 'test-support/recorded.ts');
  for (const name of ['docker', 'git', 'pnpm']) {
    program(
      `programs/${name}`,
      `exec '${process.execPath}' '${recorder}' '${at('settings')}' ${name} "$@"`,
    );
  }
  // What Docker gives a password to by itself, where a computer has it.
  for (const name of ['pass', 'docker-credential-pass', 'docker-credential-secretservice']) {
    program(`helpers/${name}`, `echo asked >> '${at('helper')}'; exit 1`);
  }
  const path = process.env.PATH ?? '';
  const settings: Settings = {
    log: at('calls'),
    hooked: at('hooked'),
    path: at('helpers') + delimiter + path,
    ...(hook ? { hook } : {}),
  };
  writeFileSync(at('settings'), JSON.stringify(settings));
  for (const name of ['calls', 'hooked']) writeFileSync(at(name), '');
  const linesOf = (name: string): string[] =>
    readFileSync(at(name), 'utf8')
      .split('\n')
      .filter((line) => line !== '');
  writeFileSync(at('summary'), 'Before.\n');
  const ended = await publish(suite, of, {
    PATH: at('programs') + delimiter + path,
    HOME: at('home'),
    TMPDIR: at('temporary'),
    // The package manager keeps its own compiled code there.
    NODE_DISABLE_COMPILE_CACHE: '1',
    GITHUB_STEP_SUMMARY: at('summary'),
    RCM_REGISTRY: registry.address,
    RCM_IMAGE_PREFIX: prefix,
    RCM_COMMIT: of.commit,
    RCM_REGISTRY_USER: registry.user,
    RCM_REGISTRY_TOKEN: token,
  });
  return {
    ...ended,
    calls: linesOf('calls').map((line) => JSON.parse(line) as Call),
    summary: readFileSync(at('summary'), 'utf8'),
    left: [
      ...readdirSync(at('temporary')),
      ...readdirSync(at('home')).filter((name) => name === '.docker'),
    ],
    askedHelper: existsSync(at('helper')),
    hooked: linesOf('hooked').map((line) => JSON.parse(line) as number | null),
  };
}

/** The first words of every call of Docker, in their order. */
const dockerCalls = ({ calls }: Published): string[] =>
  calls.filter(({ program }) => program === 'docker').map(({ args }) => args[0] ?? '');

/** The names by digest that a run reported, of which there are two and nothing else. */
function reported({ stdout }: Published, prefix = mainPrefix): string[] {
  const lines = stdout.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 2, stdout);
  lines.forEach((line, index) => {
    const name = `${registry.address}/${prefix}/${names[index] ?? ''}`;
    assert.equal(line.replace(/@sha256:[0-9a-f]{64}$/, '@'), `${name}@`);
  });
  return lines;
}

/** The token as it is and as Docker writes it down, with the user before it. */
const formsOf = (token: string): string[] => [
  token,
  Buffer.from(`${registry.user}:${token}`).toString('base64').replaceAll('=', ''),
  Buffer.from(token).toString('base64').replaceAll('=', ''),
];
const holdsToken = (text: string, token = registry.token): boolean =>
  formsOf(token).some((form) => text.includes(form));

const tagsOfAll = (prefix = mainPrefix): Promise<string[][]> =>
  Promise.all(names.map((name) => registry.tagsOf(`${prefix}/${name}`)));

let first: Published;
/** The images as a server gets them: taken from the registry by the digest reported. */
let pulled: string[];
before(async () => {
  registry = await startRegistry(suite);
  copy = committedCopy(suite);
  first = await published();
  assert.deepEqual([first.status, first.stderr], [0, '']);
  pulled = reported(first);

  // The local ones go first, so that nothing but the registry can answer.
  for (const name of names) {
    run(['image', 'rm', '--force', `${registry.address}/${mainPrefix}/${name}:${copy.commit}`]);
  }
  const login = ['--config', makeFolder()];
  run(
    [...login, 'login', `--username=${registry.user}`, '--password-stdin', registry.address],
    registry.token,
  );
  for (const name of pulled) {
    assert.notEqual(attempted(['image', 'inspect', name]).status, 0, name);
    run([...login, 'pull', '--quiet', name]);
  }
});
after(removeAll);

test('publish: each image is pushed and can be pulled by the digest it reports [LD-15/121]', async () => {
  // They were pulled by it, in `before`, and they run.
  const [database = '', application = ''] = pulled;
  assert.match(once([], database, ['postgres', '--version']).stdout, /^postgres .*\b18\.\d/);
  assert.match(once([], application, ['node', '--version']).stdout, /^v26\./);

  assert.equal(
    first.summary,
    `Before.\n## Images of ${copy.commit}\n\n- \`${database}\`\n- \`${application}\`\n`,
  );
  // Each digest is that of one image, and not of a list of an image and what is said of it.
  const authorization = `Basic ${Buffer.from(`${registry.user}:${registry.token}`).toString('base64')}`;
  const manifests = [
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
  ].join(', ');
  for (const name of pulled) {
    const path = name.replace(`${registry.address}/`, '').replace('@', '/manifests/');
    const answer = await fetch(`http://${registry.address}/v2/${path}`, {
      headers: { authorization, accept: manifests },
    });
    const { mediaType } = (await answer.json()) as { mediaType: string };
    assert.match(mediaType, /\.(?:image|distribution)\.manifest\.v\d\+json$/, name);
  }
  // The commit is the one tag: none that moves.
  assert.deepEqual(await tagsOfAll(), [[copy.commit], [copy.commit]]);
  assert.deepEqual(first.left, []);

  // The same commit once more: it is there already, and is told by the same digests.
  const second = await published();
  assert.deepEqual(
    [second.status, second.stdout, second.summary],
    [0, first.stdout, first.summary],
  );
  assert.equal(
    second.stderr,
    names.map((name) => `publish: ${name} of this commit is there already\n`).join(''),
  );
  assert.ok(!dockerCalls(second).includes('push'));

  // Docker finds the context of an earlier build by the last part of its path and by this
  // file of the settings. With the same two in every run its cache keeps one, and not one more.
  const contexts = [first, second].map(({ calls }) =>
    calls
      .filter(({ args }) => args[0] === 'build')
      .map(({ args, env }) => [
        basename(args.at(-1) ?? ''),
        env.BUILDX_CONFIG && readFileSync(join(env.BUILDX_CONFIG, '.buildNodeID'), 'utf8'),
      ]),
  );
  assert.deepEqual(contexts, [
    names.map((name) => [name, 'rcm-tests']),
    names.map((name) => [name, 'rcm-tests']),
  ]);
});

test('publish: an image carries its commit, and the server answers with it [ADR-001]', async () => {
  for (const name of pulled) {
    const labels = JSON.parse(
      run(['image', 'inspect', '--format={{json .Config.Labels}}', name]),
    ) as Record<string, string>;
    assert.equal(labels['org.opencontainers.image.revision'], copy.commit, name);
    assert.equal(
      labels['org.opencontainers.image.source'],
      `https://github.com/${mainPrefix}`,
      name,
    );
  }
  const server = start('server', ['--publish=127.0.0.1::4100'], pulled[1] ?? '');
  const health = async (): Promise<unknown> =>
    (await fetch(`http://127.0.0.1:${String(portOf(server, 4100))}/healthz`)).json();
  await until('the server answers', 30, () =>
    health().then(
      () => true,
      () => false,
    ),
  );
  assert.deepEqual(await health(), { status: 'ok', build: copy.commit });
});

test('publish: the token stands in no argument, no other program, no line and no image [08-3]', () => {
  assert.ok(!holdsToken(first.stdout + first.stderr + first.summary));
  for (const name of pulled) {
    assert.ok(!holdsToken(run(['image', 'inspect', name])), name);
    const history = run(['history', '--no-trunc', '--format={{json .}}', name]);
    assert.ok(history.length > 1000);
    assert.ok(!holdsToken(history), name);
  }

  for (const program of ['docker', 'git', 'pnpm']) {
    assert.ok(
      first.calls.some((call) => call.program === program),
      program,
    );
  }
  for (const { program, args, env, running } of first.calls) {
    const what = `${program} ${args.join(' ')}`;
    assert.ok(!('RCM_REGISTRY_TOKEN' in env), what);
    assert.ok(!holdsToken(JSON.stringify([args, env])), what);
    assert.ok(running.some((line) => line.includes('tools/deploy/publish.ts')));
    // Everything an image takes was fetched and checked before it is built.
    if (args[0] === 'build') assert.ok(args.includes('--network=none'), what);
    assert.ok(!holdsToken(running.join('\n')), what);
  }
  assert.deepEqual(dockerCalls(first), [
    ...['build', 'build', 'login'],
    // Whether they are there already, and then each push with the digest it is held by.
    ...['buildx', 'buildx', 'push', 'buildx', 'push', 'buildx'],
    'logout',
  ]);
  // What Docker writes down stands in a folder of this run, and in no store of the computer.
  assert.ok(!first.askedHelper, 'a helper was asked for a password or given one');
  const folders = new Set(
    first.calls.filter(({ program }) => program === 'docker').map(({ env }) => env.DOCKER_CONFIG),
  );
  assert.equal(folders.size, 1);
  const [folder = ''] = folders;
  assert.match(folder, /\/temporary\//);
  assert.ok(!existsSync(folder));
});

test('publish: a token the registry does not take publishes nothing and is told to nobody [08-3]', async () => {
  const prefix = newPrefix();
  const token = registry.token.split('').reverse().join('');
  // A registry may say again what it was sent, and Docker prints what it says.
  const says = formsOf(token).join(' and ');
  const refused = await published({
    prefix,
    token,
    hook: { when: 'before', words: 'docker login', line: `echo '${says}' >&2` },
  });
  assert.deepEqual(refused.hooked, [0]);
  assert.deepEqual([refused.status, refused.stdout], [3, '']);
  assert.equal(refused.stderr, 'publish: the login at the registry failed: unauthorized\n');
  assert.equal(refused.summary, 'Before.\n');
  assert.deepEqual(refused.left, []);
  assert.ok(!dockerCalls(refused).includes('push'));
  assert.deepEqual(await tagsOfAll(prefix), [[], []]);
});

test('publish: a registry that goes away fails the run, and the next run ends well [LD-15/121]', async () => {
  const between = newPrefix();
  const stopped = await published({
    prefix: between,
    hook: {
      when: 'before',
      words: `docker push ${registry.address}/${between}/application`,
      line: `docker stop -t 5 ${registry.container} >/dev/null`,
    },
  });
  assert.deepEqual(stopped.hooked, [0]);
  // Nothing is reported of the one that is there.
  assert.deepEqual([stopped.status, stopped.stdout, stopped.summary], [3, '', 'Before.\n']);
  assert.equal(stopped.stderr, 'publish: the push of application failed: connection refused\n');
  assert.deepEqual(stopped.left, []);

  const away = await published({ prefix: between });
  assert.deepEqual([away.status, away.stdout], [3, '']);
  assert.equal(away.stderr, 'publish: the login at the registry failed: connection refused\n');
  assert.deepEqual(away.left, []);

  await registry.start();
  assert.deepEqual(await tagsOfAll(between), [[copy.commit], []]);
  const again = await published({ prefix: between });
  assert.deepEqual(
    [again.status, again.stderr],
    [0, 'publish: database of this commit is there already\n'],
  );
  reported(again, between);
  assert.deepEqual(await tagsOfAll(between), [[copy.commit], [copy.commit]]);
});

test('publish: a registry that cannot answer is not taken for one without the images [LD-15/121]', async () => {
  const prefix = newPrefix();
  const silent = await published({
    prefix,
    hook: {
      when: 'after',
      words: 'docker login',
      line: `docker stop -t 5 ${registry.container} >/dev/null`,
    },
  });
  await registry.start();
  assert.deepEqual(silent.hooked, [0]);
  assert.deepEqual([silent.status, silent.stdout], [3, '']);
  assert.equal(
    silent.stderr,
    'publish: asking the registry for database failed: connection refused\n',
  );
  assert.ok(!dockerCalls(silent).includes('push'));
  assert.deepEqual(silent.left, []);
});

/**
 * A line of shell for each time the registry is asked what it holds under a tag. The first
 * time is before the push. From the second on the registry has lost the tag, until the time
 * `back`; what it was sent is printed beside.
 */
function losing(tag: string, back: number): Settings['hook'] {
  const [repository = '', commit = ''] = tag.replace(`${registry.address}/`, '').split(':');
  const at = `/var/lib/registry/docker/registry/v2/repositories/${repository}/_manifests/tags/${commit}`;
  const count = join(makeFolder(), 'count');
  const move = (from: string, to: string): string =>
    `docker exec ${registry.container} mv ${from} ${to}`;
  return {
    when: 'before',
    words: `inspect --format={{json .Manifest}} ${tag}`,
    line: [
      `echo x >> '${count}'`,
      `case $(wc -l < '${count}') in`,
      `2) ${move(at, `${at}.lost`)} ;;`,
      `${String(back)}) ${move(`${at}.lost`, at)} ;;`,
      'esac',
      `if [ $(wc -l < '${count}') -gt 1 ]; then echo '${formsOf(registry.token).join(' ')}' >&2; fi`,
    ].join('\n'),
  };
}

test('publish: a digest that cannot be read just after the push is read again [LD-15/121]', async () => {
  const again = (tag: string, seconds: number): string =>
    `${failedToRead(tag)}; once more in ${String(seconds)} s\n`;
  const failedToRead = (tag: string): string =>
    `publish: reading the digest of application failed: Docker said: ${'[struck out] '.repeat(3)}ERROR: ${tag}: not found`;

  const prefix = newPrefix();
  const tag = `${registry.address}/${prefix}/application:${copy.commit}`;
  const late = await published({ prefix, hook: losing(tag, 4) });
  assert.deepEqual(late.hooked, [0, 0, 0, 0]);
  assert.deepEqual([late.status, late.stderr], [0, again(tag, 1) + again(tag, 2)]);
  reported(late, prefix);
  assert.ok(!holdsToken(late.stderr));
  // It is read again, and never pushed again.
  assert.equal(dockerCalls(late).filter((word) => word === 'push').length, 2);

  // One that does not come back fails the run, after the last of a few times.
  const other = newPrefix();
  const lost = `${registry.address}/${other}/application:${copy.commit}`;
  const began = performance.now();
  const never = await published({ prefix: other, hook: losing(lost, 0) });
  assert.ok(performance.now() - began >= 15_000, 'it did not wait');
  assert.deepEqual(never.hooked, [0, 0, 0, 0, 0, 0]);
  assert.deepEqual([never.status, never.stdout, never.summary], [3, '', 'Before.\n']);
  assert.equal(
    never.stderr,
    [1, 2, 4, 8].map((seconds) => again(lost, seconds)).join('') + `${failedToRead(lost)}\n`,
  );
  assert.deepEqual(never.left, []);

  // Told to stop while it reads, it does not read again.
  const last = newPrefix();
  const count = join(makeFolder(), 'count');
  const stopped = await published({
    prefix: last,
    hook: {
      when: 'before',
      words: `inspect --format={{json .Manifest}} ${registry.address}/${last}/application:`,
      line: `echo x >> '${count}'; [ $(wc -l < '${count}') -eq 1 ] || { kill -TERM "$CALLER"; sleep 2; }`,
    },
  });
  assert.deepEqual(
    [stopped.status, stopped.stdout, stopped.stderr],
    [3, '', 'publish: it was told to stop\n'],
  );
  assert.equal(readFileSync(count, 'utf8'), 'x\nx\n');
  assert.deepEqual(stopped.left, []);
});

test('publish: a digest is that of the registry, and of the image that was built [LD-15/121]', async () => {
  const prefix = newPrefix();
  const name = `${registry.address}/${prefix}/database:${copy.commit}`;
  // Somebody else puts another manifest under the name before it is read back.
  const changed = await published({
    prefix,
    hook: {
      when: 'after',
      words: 'docker push',
      // A list with the image in it, which every kind of manifest can be put into.
      line: `docker buildx imagetools create --prefer-index --tag ${name} ${name}`,
    },
  });
  assert.deepEqual(changed.hooked, [0]);
  assert.deepEqual([changed.status, changed.stdout, changed.summary], [3, '', 'Before.\n']);
  assert.equal(
    changed.stderr,
    'publish: the registry holds another image under the name of database\n',
  );
});

test('publish: a commit that has images of another content keeps them [LD-15/121]', async () => {
  const prefix = newPrefix();
  const [database, application] = names.map(
    (name) => `${registry.address}/${prefix}/${name}:${copy.commit}`,
  );
  assert.equal((await published({ prefix })).status, 0);
  // The image of the database stays the one that was built, and that of the application is not.
  const line = `docker buildx imagetools create --prefer-index=false --tag ${String(application)} ${String(database)}`;
  const other = await published({
    prefix,
    hook: { when: 'after', words: 'docker login', line },
  });
  assert.deepEqual(other.hooked, [0]);
  assert.deepEqual([other.status, other.stdout, other.summary], [3, '', 'Before.\n']);
  assert.equal(
    other.stderr,
    'publish: application: this commit already has images of another content\n',
  );
  assert.ok(!dockerCalls(other).includes('push'));
  assert.deepEqual(other.left, []);
});

test('publish: a tree that changes after it was looked at is not built [ADR-001]', async () => {
  const of = committedCopy(suite);
  const changed = await published({
    prefix: newPrefix(),
    of,
    hook: {
      // The files of the database are copied by now, and those of the application are not whole.
      when: 'before',
      words: 'pnpm install',
      line: `echo '# changed' >> '${of.folder}/deploy/database/postgresql.conf'`,
    },
  });
  assert.equal(changed.hooked[0], 0);
  assert.deepEqual([changed.status, changed.stdout], [1, '']);
  assert.equal(
    changed.stderr,
    'publish: deploy/database/postgresql.conf is not as it was committed\n',
  );
  assert.deepEqual(changed.left, []);
  assert.deepEqual(dockerCalls(changed), []);
});

test('publish: told to stop, it stops what it runs and leaves no login behind [08-3]', async () => {
  for (const signal of ['TERM', 'INT', 'HUP']) {
    const prefix = newPrefix();
    const stopped = await published({
      prefix,
      hook: { when: 'before', words: 'docker push', line: `kill -${signal} "$CALLER"; sleep 2` },
    });
    assert.deepEqual([stopped.status, stopped.stdout], [3, ''], signal);
    assert.equal(stopped.stderr, 'publish: it was told to stop\n');
    assert.deepEqual(stopped.left, []);
    assert.equal(dockerCalls(stopped).at(-1), 'logout');
    assert.deepEqual(await tagsOfAll(prefix), [[], []]);
  }
});

test('publish: an image that cannot be built is not published, nor is the other [ADR-001]', async () => {
  const broken = committedCopy(suite);
  writeFileSync(
    join(broken.folder, 'deploy/application/Dockerfile'),
    'FROM scratch\nCOPY nothing-here /\n',
  );
  broken.git('add', '--all');
  broken.git(
    ...['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'],
    ...['commit', '--quiet', '--message', 'Break the build'],
  );
  const of = { ...broken, commit: broken.git('rev-parse', 'HEAD') };
  const prefix = newPrefix();
  const failed = await published({ prefix, of });
  assert.deepEqual([failed.status, failed.stdout], [3, '']);
  assert.match(
    failed.stderr,
    /^publish: the build of application failed: .*nothing-here.*not found\n$/,
  );
  assert.deepEqual(failed.left, []);
  assert.deepEqual(dockerCalls(failed), ['build', 'build']);
  assert.deepEqual(await tagsOfAll(prefix), [[], []]);
});
