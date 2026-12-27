import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { throwawayRepo } from '../check/test-support/throwaway-repo.ts';

// The runs that build and push are in `apps/api/src/publish.test.ts`: they need a registry.
const folder = mkdtempSync(join(tmpdir(), 'rcm-publish-test-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});
const programs = join(folder, 'programs');
const temporary = join(folder, 'temporary');
const called = join(folder, 'docker was called');
mkdirSync(programs);
mkdirSync(temporary);
writeFileSync(join(programs, 'docker'), `#!/bin/sh\necho "$@" >> '${called}'\nexit 1\n`);
chmodSync(join(programs, 'docker'), 0o755);

const token = randomBytes(24).toString('base64url');
const good = {
  RCM_REGISTRY: '127.0.0.1:5000',
  RCM_IMAGE_PREFIX: 'own/repository',
  RCM_COMMIT: 'a'.repeat(40),
  RCM_REGISTRY_USER: 'publisher',
  RCM_REGISTRY_TOKEN: token,
};
const asked = {
  RCM_REGISTRY: 'a host, without a scheme',
  RCM_IMAGE_PREFIX: '<owner>/<repository> in small letters',
  RCM_COMMIT: '40 hexadecimal characters',
  RCM_REGISTRY_USER: 'the name of a user',
  RCM_REGISTRY_TOKEN: 'a token without a space',
};

function run(
  settings: Partial<Record<keyof typeof good, string>>,
  script = join(import.meta.dirname, 'publish.ts'),
  ...args: string[]
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      PATH: programs + delimiter + (process.env.PATH ?? ''),
      GIT_CONFIG_GLOBAL: '/dev/null',
      TMPDIR: temporary,
      ...settings,
    },
  });
}
const nothingWasMade = (): void => {
  assert.ok(!existsSync(called), 'docker was called');
  assert.deepEqual(readdirSync(temporary), []);
};

test('publish: a variable that is missing or of another form is named, and nothing is built [LD-15/121]', () => {
  const wrong: Record<keyof typeof good, string[]> = {
    RCM_REGISTRY: [
      'https://ghcr.io',
      'ghcr.io/own',
      // Docker takes a name without a dot for a folder of its own registry.
      'ghcr',
      // A port is for the registry of a test, on this computer.
      'ghcr.io:5000',
      'GHCR.io',
      '-ghcr.io',
      'ghcr..io',
      'localhost:',
      'ghcr.io\n',
      'ghcr.io x',
    ],
    RCM_IMAGE_PREFIX: [
      'Own/repository',
      'own/Repository',
      'own',
      'own/repository/more',
      '/repository',
      'own/',
      'own/../other',
      'own/repository:latest',
      'own/repository@x',
      '-own/repository',
      'own/repository\n',
    ],
    RCM_COMMIT: [
      'a'.repeat(39),
      'a'.repeat(41),
      'A'.repeat(40),
      'g'.repeat(40),
      'latest',
      `${'a'.repeat(40)}\n`,
    ],
    RCM_REGISTRY_USER: ['--password=x', 'own er', 'own:er', 'publisher\n'],
    RCM_REGISTRY_TOKEN: [`${token} `, `${token}\n`, `${token}\n${token}`, 'tökén'],
  };
  for (const name of Object.keys(good) as (keyof typeof good)[]) {
    const line = `publish: ${name} must be ${asked[name]}\n`;
    for (const value of [undefined, '', ...wrong[name]]) {
      const { status, stdout, stderr } = run({ ...good, [name]: value });
      assert.deepEqual([status, stdout, stderr], [2, '', line], JSON.stringify(value));
    }
  }
  // All that is wrong is told at once.
  assert.equal(
    run({}).stderr,
    Object.entries(asked)
      .map(([name, form]) => `publish: ${name} must be ${form}\n`)
      .join(''),
  );
  // What the pipeline gives has the form: it is the commit that these runs lack.
  for (const RCM_REGISTRY_USER of ['some-body', 'dependabot[bot]']) {
    const real = { RCM_REGISTRY: 'ghcr.io', RCM_IMAGE_PREFIX: 'some-body/an-app-2.x_y' };
    assert.equal(run({ ...good, ...real, RCM_REGISTRY_USER }).status, 1, RCM_REGISTRY_USER);
  }
  const more = run(good, undefined, '--dry-run');
  assert.deepEqual(
    [more.status, more.stderr],
    [2, 'publish: it takes no words, only its variables\n'],
  );
  nothingWasMade();
});

test('publish: a tree that is not the commit is refused, and nothing is built [ADR-001]', (t) => {
  const repo = throwawayRepo(t, { 'packages/one/src/index.ts': 'committed' });
  const commit = repo.mustGit('rev-parse', 'HEAD');
  const publish = (settings = {}): ReturnType<typeof run> =>
    run({ ...good, RCM_COMMIT: commit, ...settings }, join(repo.dir, 'tools/deploy/publish.ts'));
  const refused = (path: string): void => {
    const { status, stdout, stderr } = publish();
    assert.deepEqual(
      [status, stdout, stderr],
      [1, '', `publish: ${path} is not as it was committed\n`],
    );
    nothingWasMade();
  };

  repo.write('packages/one/src/index.ts', 'edited');
  refused('packages/one/src/index.ts');
  repo.mustGit('add', '--all');
  refused('packages/one/src/index.ts');
  repo.mustGit('reset', '--quiet', '--hard');
  repo.write('notes.txt', '');
  repo.mustGit('config', 'status.showUntrackedFiles', 'no');
  refused('notes.txt');
  rmSync(join(repo.dir, 'notes.txt'));
  repo.mustGit('rm', '--quiet', 'versions.json');
  refused('versions.json');
  repo.mustGit('reset', '--quiet', '--hard');

  const other = publish({ RCM_COMMIT: good.RCM_COMMIT });
  assert.deepEqual(
    [other.status, other.stderr],
    [1, `publish: the working tree is of another commit than ${good.RCM_COMMIT}\n`],
  );
  nothingWasMade();

  // Git that fails is told in a line: a folder that is no repository, and no git at all.
  const head = join(repo.dir, '.git/HEAD');
  const kept = readFileSync(head);
  writeFileSync(head, 'broken');
  const lost = publish();
  assert.deepEqual([lost.status, lost.stdout], [1, '']);
  assert.match(lost.stderr, /^publish: git could not say what the working tree is: fatal: .*\n$/);
  writeFileSync(head, kept);
  const none = publish({ PATH: programs });
  assert.deepEqual([none.status, none.stdout], [3, '']);
  assert.equal(none.stderr, 'publish: git is not on this computer\n');
  const nowhere = publish({ TMPDIR: join(folder, 'nowhere') });
  assert.deepEqual([nowhere.status, nowhere.stdout], [3, '']);
  assert.match(nowhere.stderr, /^publish: ENOENT.*\n$/);
  nothingWasMade();

  // What is ignored is in no image: it goes on, as far as this repository without images goes.
  repo.write('dist/notes.txt', '');
  const { status, stdout, stderr } = publish();
  assert.deepEqual([status, stdout], [3, '']);
  assert.match(stderr, /^publish: the build context of database was not made: ENOENT.*\n$/);
  nothingWasMade();
});
