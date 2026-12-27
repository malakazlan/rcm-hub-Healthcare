import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFiles, readText } from './repo-files.ts';

const install = 'pnpm install --frozen-lockfile';
const check = 'pnpm check --all';

const publish = 'pnpm deploy:publish';

const valuesOf = (key: string, workflow: string): string[] =>
  [...workflow.matchAll(new RegExp(`\\b${key}["']?\\s*:(.*)$`, 'gm'))].map((match) =>
    (match[1] ?? '').trim(),
  );
const unpinned = (workflow: string): string[] =>
  valuesOf('uses', workflow).filter((action) => !/^[\w./-]+@[0-9a-f]{40} # v[\d.]+$/.test(action));

/** What both jobs begin with: the code, the tools and what is installed. */
const setUp = `
    steps:
      - uses: actions/checkout@<commit>
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: pnpm/action-setup@<commit>
      - uses: actions/setup-node@<commit>
        with:
          node-version-file: package.json
          cache: pnpm
      - run: ${install}`;

/**
 * The whole workflow, but for its comments and the commits of its actions. A command, a right,
 * an event or a place for the token that is not here is refused, so a change of the pipeline is
 * a change of this list. The two are held against each other as text, line by line: there is no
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
  check:
    runs-on: ubuntu-24.04
    timeout-minutes: 15${setUp}
      - run: ${check}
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

/** The first line in which a workflow is not the one allowed, or null. */
function difference(workflow: string): string | null {
  const lines = workflow
    .split('\n')
    .filter((line) => !/^ *(?:#.*)?$/.test(line))
    .map((line) => line.replace(/^( *- uses: [\w./-]+)@[0-9a-f]{40} # v[\d.]+$/, '$1@<commit>'));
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
  // Both jobs begin with the same actions, by the same commits.
  const actions = valuesOf('uses', workflow);
  assert.equal(actions.length, 6);
  assert.deepEqual(actions.slice(3), actions.slice(0, 3));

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
    'the check may write': [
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

test('structure: the pipeline installs with a frozen lock file [ADR-001]', () => {
  assert.deepEqual(gitFiles('--cached', 'pnpm-lock.yaml'), ['pnpm-lock.yaml']);
  for (const text of workflows()) {
    assert.deepEqual(valuesOf('run', text), [install, check, install, publish]);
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
