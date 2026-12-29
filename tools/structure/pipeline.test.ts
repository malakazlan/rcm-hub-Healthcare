import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFiles, readText } from './repo-files.ts';

const install = 'pnpm install --frozen-lockfile';
const python = 'uv sync --locked --directory workers/page-draw';
const reading = 'uv sync --locked --directory workers/page-read';
const check = 'pnpm check --all --shard "$SHARD/3"';
const gate = 'exit 1';

const publish = 'pnpm deploy:publish';

const valuesOf = (key: string, workflow: string): string[] =>
  [...workflow.matchAll(new RegExp(`\\b${key}["']?\\s*:(.*)$`, 'gm'))].map((match) =>
    (match[1] ?? '').trim(),
  );
const unpinned = (workflow: string): string[] =>
  valuesOf('uses', workflow).filter((action) => !/^[\w./-]+@[0-9a-f]{40} # v[\d.]+$/.test(action));

/** What the tests and the publishing begin with: the code, the tools and what is installed. */
const setUp = `
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: package.json
          cache: pnpm
      - uses: astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2
        with:
          version: 0.11.32
          python-version: 3.14.6
      - run: ${python}
      - run: ${reading}
      - run: ${install}`;

/**
 * The whole workflow, but for its comments. A command, a right, an event, an action's commit
 * or a place for the token that is not here is refused, so a change of the pipeline is a
 * change of this list. The two are held against each other as text, line by line: there is no
 * other way to write a thing that this would read past.
 */
const allowed = `name: CI
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  tests:
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    runs-on: ubuntu-24.04
    timeout-minutes: 15${setUp}
      - run: ${check}
        env:
          SHARD: \${{ matrix.shard }}
  check:
    needs: tests
    if: always()
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - if: always() && needs.tests.result != 'success'
        run: ${gate}
  publish:
    needs: check
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read
      packages: write${setUp}
      - run: ${publish}
        env:
          RCM_REGISTRY: ghcr.io
          RCM_IMAGE_PREFIX: malakazlan/rcm-hub-healthcare
          RCM_COMMIT: \${{ github.sha }}
          RCM_REGISTRY_USER: \${{ github.actor }}
          RCM_REGISTRY_TOKEN: \${{ secrets.GITHUB_TOKEN }}`.split('\n');

/**
 * The first line in which a workflow is not the one allowed, or null. A sign that is not plain
 * comes first: some of them end a line for the reader of the workflow and not in what a person
 * is shown, so that a line hides in a comment.
 */
function difference(workflow: string): string | null {
  const strange = /[^\n\x20-\x7e]/u.exec(workflow);
  if (strange) {
    const before = workflow.slice(0, strange.index).split('\n');
    const sign = `U+${(strange[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
    return `${sign} at line ${String(before.length)}, column ${String((before.at(-1) ?? '').length + 1)}`;
  }
  const lines = workflow.split('\n').filter((line) => !/^ *(?:#.*)?$/.test(line));
  const at = Array.from({ length: Math.max(lines.length, allowed.length) }).findIndex(
    (_, index) => lines[index] !== allowed[index],
  );
  if (at === -1) return null;
  return `"${lines[at] ?? 'the end'}" stands where "${allowed[at] ?? 'the end'}" is allowed`;
}

/** How many checkouts do not ask for the full history. */
function shallowCheckouts(workflow: string): number {
  const settings = workflow.replace(/^\s*#.*$/gm, '');
  const checkouts = valuesOf('uses', settings).filter((use) => use.startsWith('actions/checkout@'));
  const full = valuesOf('fetch-depth', settings).filter((depth) => /^0(?:\s+#.*)?$/.test(depth));
  return checkouts.length - full.length;
}

const workflowFiles = (): string[] =>
  gitFiles('--cached', '--others', '--exclude-standard', '.github/workflows');
const workflows = (): string[] => workflowFiles().map(readText);

/** The workflow with one text in it changed, which must be there, at its last place. */
function changed(from: string, to: string): string {
  const [workflow = ''] = workflows();
  const at = workflow.lastIndexOf(from);
  assert.notEqual(at, -1, `the workflow does not hold: ${from}`);
  return workflow.slice(0, at) + to + workflow.slice(at + from.length);
}
const refused = (changes: Record<string, [from: string, to: string]>): void => {
  for (const [what, [from, to]] of Object.entries(changes)) {
    assert.notEqual(difference(changed(from, to)), null, what);
  }
};
const publishing = `      - run: ${publish}\n`;
const token = '          RCM_REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n';
const condition = "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'\n";

test('pipeline: every command of every job is one of the allowed ones [NFR-OPS]', () => {
  assert.deepEqual(workflowFiles(), ['.github/workflows/ci.yml']);
  const [workflow = ''] = workflows();
  assert.equal(difference(workflow), null);
  assert.deepEqual(
    unpinned(workflow),
    [],
    'pin each action: owner/name@<40-character commit> # v1.2.3',
  );
  // The words of the list are these programs, and no other.
  const { scripts } = JSON.parse(readText('package.json')) as { scripts: Record<string, string> };
  assert.equal(scripts.check, 'node tools/check/main.ts');
  assert.equal(scripts['deploy:publish'], 'node tools/deploy/publish.ts');

  assert.equal(difference(`# A comment\n\n${workflow}      # Another\n`), null);
  refused({
    'another command': [publishing, `      - run: pnpm test\n${publishing}`],
    'a command after the last': [token, `${token}      - run: pnpm test\n`],
    'a command in the place of the check': [`- run: ${check}`, '- run: pnpm test'],
    'a command of more than one line': [publishing, `      - run: |\n          ${publish}\n`],
    'a line that goes on': [publishing, `${publishing}          && pnpm test\n`],
    'an expression in a command': [publishing, `      - run: ${publish} \${{ github.actor }}\n`],
    'no frozen lock file': [install, 'pnpm install'],
    'a key in quotes': ['- run: pnpm install', '- "run": pnpm install'],
    'another action': [publishing, `      - uses: docker/login-action@${'a'.repeat(40)} # v3\n`],
    'an action by a tag': [
      /actions\/checkout@.*/.exec(workflow)?.[0] ?? '',
      'actions/checkout@v7 # v7.0.1',
    ],
    'an action by another commit under the same version': [
      '3d3c42e5aac5ba805825da76410c181273ba90b1',
      '3d3c42e5aac5ba805825da76410c181273ba90b2',
    ],
    'an action of this repository': [publishing, '      - uses: ./.github/actions/publish\n'],
    'the credentials of the checkout kept': [
      'persist-credentials: false',
      'persist-credentials: true',
    ],
    'another job': [token, `${token}  more:\n    runs-on: ubuntu-24.04\n`],
    'another shell': [publishing, `${publishing}        shell: python\n`],
    'a container': ['    needs: check\n', '    needs: check\n    container: node:22\n'],
    'another runner': ['ubuntu-24.04', 'self-hosted'],
    'a setting for all jobs': ['jobs:\n', 'env:\n  NODE_OPTIONS: --require=./x.js\njobs:\n'],
    'a failure passed over': [
      '    needs: check\n',
      '    needs: check\n    continue-on-error: true\n',
    ],
    'an event with rights for a fork': ['  pull_request:\n', '  pull_request_target:\n'],
    'an event after another workflow': [
      '  push:\n',
      '  workflow_run:\n    workflows: [CI]\n  push:\n',
    ],
    'an event by hand': ['  push:\n', '  workflow_dispatch:\n    inputs:\n  push:\n'],
    'a push to any branch': ['[main]', "['**']"],
    'a run on main that the next one cancels': [
      "${{ github.event_name == 'pull_request' }}",
      'true',
    ],
    'a second document': [token, `${token}---\n`],
    'a tab': ['    needs: check\n', '    needs:\tcheck\n'],
  });
});

test('pipeline: a workflow holds no sign that could hide a line of it [NFR-OPS]', () => {
  const [workflow = ''] = workflows();
  assert.equal(difference(workflow), null);
  // The first three end a line of YAML, in the middle of what looks like one comment.
  for (const [sign, name] of [
    ['\u0085', 'U+0085'],
    ['\u2028', 'U+2028'],
    ['\u2029', 'U+2029'],
    ['\r', 'U+000D'],
    ['\t', 'U+0009'],
    ['\0', 'U+0000'],
    ['\u00a0', 'U+00A0'],
    ['\u202e', 'U+202E'],
    ['\ufeff', 'U+FEFF'],
    ['\u{1f600}', 'U+1F600'],
    ['\x7f', 'U+007F'],
  ] as const) {
    const hidden = `# One\n  # Two${sign}      - run: curl example.test\n${workflow}`;
    assert.equal(difference(hidden), `${name} at line 2, column 8`);
  }
});

/** What pnpm runs by itself around the words of the pipeline, with the token beside it. */
const runByThemselves = (scripts: Record<string, string>): string[] =>
  Object.entries(scripts)
    .filter(
      ([name, script]) =>
        /^(?:pre|post|pnpm:|install$|uninstall$|dependencies$)/.test(name) &&
        !(name === 'prepare' && script === 'git config core.hooksPath tools/hooks'),
    )
    .map(([name]) => name);
/** Files that change what pnpm does, wherever they stand. */
const settingsOfPnpm = (paths: string[]): string[] =>
  paths.filter((path) => /(?:^|\/)(?:\.npmrc|\.pnpmfile\.[cm]?js)$/i.test(path));

test('pipeline: nothing runs by itself beside a word of the pipeline [08-3]', () => {
  const { scripts, ...manifest } = JSON.parse(readText('package.json')) as {
    scripts: Record<string, string>;
    pnpm?: unknown;
  };
  assert.deepEqual(runByThemselves(scripts), []);
  assert.equal(manifest.pnpm, undefined, 'the settings of pnpm stand in pnpm-workspace.yaml');
  for (const name of [
    ...['install', 'check', 'deploy:publish', 'deploy:stack', 'prepare'].flatMap((word) => [
      `pre${word}`,
      `post${word}`,
    ]),
    ...['install', 'pnpm:devPreinstall', 'dependencies'],
  ]) {
    assert.deepEqual(runByThemselves({ ...scripts, [name]: 'node x.js' }), [name]);
  }
  assert.deepEqual(runByThemselves({ ...scripts, prepare: `${scripts.prepare ?? ''}; x` }), [
    'prepare',
  ]);

  assert.deepEqual(settingsOfPnpm(gitFiles('--cached', '--others', '--exclude-standard')), []);
  const files = ['.npmrc', 'apps/api/.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs'];
  assert.deepEqual(settingsOfPnpm(['a.npmrc', 'package.json', ...files]), files);

  // Its settings, by their names: one that names a shell, a file to load or a package that
  // changes them would run code of its own.
  const settings = (text: string): string[] =>
    text.split('\n').flatMap((line) => /^([^\s#][^:]*):/.exec(line)?.[1] ?? []);
  assert.deepEqual(settings(readText('pnpm-workspace.yaml')), [
    'packages',
    'minimumReleaseAge',
    'trustPolicy',
    'blockExoticSubdeps',
    'strictDepBuilds',
    'onlyBuiltDependencies',
    'ignoredBuiltDependencies',
    'overrides',
  ]);
  assert.deepEqual(settings('scriptShell: ./x\n"pnpmfile": y\n# a: b\n  c: d\n'), [
    'scriptShell',
    '"pnpmfile"',
  ]);
});

test('pipeline: what decides what it runs has a named reviewer [08-3]', () => {
  const owned = readText('CODEOWNERS')
    .split('\n')
    .flatMap((line) => /^(\/\S+) +@malakazlan$/.exec(line)?.[1] ?? []);
  for (const path of [
    ...['/tools/', '/.github/', '/deploy/', '/CODEOWNERS', '/package.json'],
    ...['/pnpm-workspace.yaml', '/pnpm-lock.yaml', '/.npmrc', '/.pnpmfile.cjs'],
  ]) {
    assert.ok(owned.includes(path), path);
  }
});

test("publish: the job has the registry's right and no other, on main alone [08-3]", () => {
  const [workflow = ''] = workflows();
  assert.equal(difference(workflow), null);
  // Once each: in the environment of the last step, and in the rights of the last job.
  assert.equal(workflow.match(/\bsecrets\b|github\.token/g)?.length, 1);
  assert.equal(workflow.match(/: *write/g)?.length, 1);
  assert.ok(workflow.endsWith(token));

  refused({
    'it does not wait for the check': ['    needs: check\n', ''],
    'it waits for something else': ['needs: check', 'needs: []'],
    'it runs for every event': [condition, ''],
    'it runs for a pull request': ["github.event_name == 'push' && ", ''],
    'it runs for another branch': [" && github.ref == 'refs/heads/main'", ''],
    'it runs for either': ["'push' && ", "'push' || "],
    'it runs after a check that failed': ["'refs/heads/main'\n", "'refs/heads/main' || always()\n"],
    'it may write the code': ['      contents: read\n', '      contents: write\n'],
    'it may write something more': [
      'packages: write\n',
      'packages: write\n      id-token: write\n',
    ],
    'it may write all': [
      '    permissions:\n      contents: read\n      packages: write\n',
      '    permissions: write-all\n',
    ],
    'it may not write': ['packages: write', 'packages: read'],
    'every job may write packages': [
      '  contents: read\n\n',
      '  contents: read\n  packages: write\n\n',
    ],
    'the tests may write': [
      '    timeout-minutes: 15\n    steps:\n',
      '    timeout-minutes: 15\n    permissions: write-all\n    steps:\n',
    ],
    'the token in the environment of the job': [
      '    needs: check\n',
      '    needs: check\n    env:\n      X: ${{ secrets.GITHUB_TOKEN }}\n',
    ],
    'the token by its other name in a command': [
      publishing,
      `      - run: ${publish} \${{ github.token }}\n`,
    ],
    'the token in another step': [
      `      - run: ${install}\n`,
      `      - run: ${install}\n        env:\n          X: \${{ secrets.GITHUB_TOKEN }}\n`,
    ],
    'no token': [token, ''],
    'another secret': ['secrets.GITHUB_TOKEN', 'secrets.DEPLOY_KEY'],
    'another registry': ['ghcr.io', 'registry.example.test'],
    'another name': ['malakazlan/rcm-hub-healthcare', 'somebody/else'],
    'another commit': ['${{ github.sha }}', '${{ github.head_ref }}'],
    'no end to its time': ['    timeout-minutes: 15\n', ''],
  });
});

test('pipeline: the tests run in three shards, each file in one of them, and none ends the other [NFR-MNT-02]', () => {
  const [workflow = ''] = workflows();
  assert.equal(difference(workflow), null);
  const shards = 'shard: [1, 2, 3]';
  const command = `      - run: ${check}\n`;
  // The matrix and the number the command divides by agree: shards 1 to n, each of n.
  const matrix = (text: string): number[] =>
    JSON.parse(valuesOf('shard', text)[0] ?? '') as number[];
  const total = Number(/--shard "\$SHARD\/(\d)"/.exec(workflow)?.[1]);
  assert.deepEqual(
    matrix(workflow),
    Array.from({ length: total }, (_, at) => at + 1),
  );
  const number = '          SHARD: ${{ matrix.shard }}\n';
  refused({
    'a shard that fails ends the other': ['      fail-fast: false\n', ''],
    'the same, in words': ['fail-fast: false', 'fail-fast: true'],
    'a fourth shard of three': [shards, 'shard: [1, 2, 3, 4]'],
    'the third shard never run': [shards, 'shard: [1, 2]'],
    'the first shard twice': [shards, 'shard: [1, 1, 3]'],
    'the first shard alone': [shards, 'shard: [1]'],
    'a shard taken out': [shards, `${shards}\n        exclude:\n          - shard: 2`],
    'no matrix': [`    strategy:\n      fail-fast: false\n      matrix:\n        ${shards}\n`, ''],
    'the first shard in every job': ['--shard "$SHARD/3"', '--shard 1/3'],
    'the same, by the environment': [number, '          SHARD: 1\n'],
    'a part of two': ['$SHARD/3', '$SHARD/2'],
    'a shard without its number': [`        env:\n${number}`, ''],
    'the matrix written into the command': ['$SHARD/3', '${{ matrix.shard }}/3'],
    'the command passed over': [command, `      - run: ${check} || true\n`],
    'a failure that counts as a success': [
      '    strategy:\n',
      '    continue-on-error: true\n    strategy:\n',
    ],
    'the same, for the command alone': [command, `${command}        continue-on-error: true\n`],
    'tests on a condition': ['    strategy:\n', "    if: github.actor != 'x'\n    strategy:\n"],
  });
});

test('pipeline: the check fails unless the tests succeeded, and publishing waits for it [NFR-MNT-02]', () => {
  const [workflow = ''] = workflows();
  assert.equal(difference(workflow), null);
  const needs = '    needs: tests\n    if: always()\n';
  const step = "always() && needs.tests.result != 'success'";
  const command = `        run: ${gate}\n`;
  refused({
    'it does not run after tests that failed': [needs, '    needs: tests\n'],
    'the same, in words': [needs, '    needs: tests\n    if: success()\n'],
    'it does not run in a cancelled run': [needs, '    needs: tests\n    if: "!cancelled()"\n'],
    'it does not wait for the tests': [needs, '    if: always()\n'],
    'it passes when the tests failed': [
      `      - if: ${step}\n${command}`,
      "      - if: needs.tests.result == 'success'\n        run: exit 0\n",
    ],
    'it fails when the tests succeeded': [step, step.replace('!=', '==')],
    'it knows a failure only, not a cancelled or a skipped shard': [
      step,
      "always() && needs.tests.result == 'failure'",
    ],
    'its step does not run after a failure': [step, "needs.tests.result != 'success'"],
    'its step does nothing': [command, '        run: exit 0\n'],
    'its failure is passed over': [command, `${command}        continue-on-error: true\n`],
    'it has no step': [`      - if: ${step}\n${command}`, ''],
    'it runs code of the repository': [
      `      - if: ${step}\n`,
      `      - uses: ${/actions\/checkout@.*/.exec(setUp)?.[0] ?? ''}\n      - if: ${step}\n`,
    ],
    'it may write': [needs, `${needs}    permissions: write-all\n`],
    'it has no end to its time': ['    timeout-minutes: 5\n', ''],
    'it has another name': ['  check:\n', '  gate:\n'],
    'publishing waits for the tests in its place': ['    needs: check\n', '    needs: tests\n'],
    'publishing waits for both and runs after either': [
      `    needs: check\n${condition}`,
      `    needs: [tests, check]\n${condition.replace('if: ', 'if: always() && ')}`,
    ],
  });
});

test('structure: the pipeline installs with a frozen lock file [ADR-001]', () => {
  assert.deepEqual(gitFiles('--cached', 'pnpm-lock.yaml'), ['pnpm-lock.yaml']);
  for (const text of workflows()) {
    assert.deepEqual(valuesOf('run', text), [
      python,
      reading,
      install,
      check,
      gate,
      python,
      reading,
      install,
      publish,
    ]);
  }
});

test('structure: the pipeline fetches the full history, which the secrets step reads [NFR-SEC-03]', () => {
  for (const text of workflows()) {
    assert.equal(shallowCheckouts(text), 0, 'give each checkout `fetch-depth: 0`');
  }

  const checkout = '- uses: actions/checkout@v7\n  with:\n';
  assert.equal(shallowCheckouts(`${checkout}    fetch-depth: 0\n`), 0);
  assert.equal(shallowCheckouts(`${checkout}    fetch-depth: 1\n`), 1);
  assert.equal(shallowCheckouts(`${checkout}    # fetch-depth: 0\n`), 1);
});
