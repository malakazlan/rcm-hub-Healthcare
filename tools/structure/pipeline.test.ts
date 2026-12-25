import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFiles, readText } from './repo-files.ts';

const install = 'pnpm install --frozen-lockfile';
const check = 'pnpm check --all';

const valuesOf = (key: string, workflow: string): string[] =>
  [...workflow.matchAll(new RegExp(`\\b${key}["']?\\s*:(.*)$`, 'gm'))].map((match) =>
    (match[1] ?? '').trim(),
  );
const unpinned = (workflow: string): string[] =>
  valuesOf('uses', workflow).filter((action) => !/^[\w./-]+@[0-9a-f]{40} # v[\d.]+$/.test(action));
const otherCommands = (workflow: string): string[] =>
  valuesOf('run', workflow).filter((command) => command !== install && command !== check);

/** How many checkouts do not ask for the full history. */
function shallowCheckouts(workflow: string): number {
  const settings = workflow.replace(/^\s*#.*$/gm, '');
  const checkouts = valuesOf('uses', settings).filter((use) => use.startsWith('actions/checkout@'));
  const full = valuesOf('fetch-depth', settings).filter((depth) => /^0(?:\s+#.*)?$/.test(depth));
  return checkouts.length - full.length;
}

const workflows = (): string[] =>
  gitFiles('--cached', '--others', '--exclude-standard', '.github/workflows').map(readText);

test('structure: pipeline runs only check, actions pinned', () => {
  const texts = workflows();
  assert.ok(texts.length > 0, 'add .github/workflows/ci.yml');
  for (const text of texts) {
    assert.deepEqual(
      unpinned(text),
      [],
      'pin each action: owner/name@<40-character commit> # v1.2.3',
    );
    assert.deepEqual(otherCommands(text), [], `run only "${install}" and "${check}"`);
  }
  assert.ok(texts.some((text) => valuesOf('run', text).includes(check)));

  assert.equal(unpinned('- uses: actions/checkout@v7').length, 1);
  assert.equal(otherCommands('- run: pnpm test').length, 1);
  assert.equal(otherCommands('- run: |\n    pnpm test').length, 1);
});

test('structure: the pipeline installs with a frozen lock file [ADR-001]', () => {
  assert.deepEqual(gitFiles('--cached', 'pnpm-lock.yaml'), ['pnpm-lock.yaml']);
  for (const text of workflows()) {
    assert.deepEqual(valuesOf('run', text).slice(0, 2), [install, check]);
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
