import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { throwawayRepo } from './test-support/throwaway-repo.ts';

const steps = ['format', 'lint', 'types', 'tests', 'structure', 'secrets'];
const failingTest = (name: string): string =>
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n\n` +
  `test('${name}', () => {\n  assert.fail('seeded');\n});\n`;
const passingTest = `import { test } from 'node:test';\n\ntest('passes', () => undefined);\n`;

const seeds: Record<string, { path: string; text: string }> = {
  format: { path: 'notes.json', text: '{"a":\n1}\n' },
  lint: { path: 'tools/sample/a.ts', text: 'export function stop(): void {\n  debugger;\n}\n' },
  types: { path: 'tools/sample/a.ts', text: `export const count: number = 'text';\n` },
  tests: { path: 'tools/sample/a.test.ts', text: failingTest('sample') },
  structure: { path: 'tools/structure/a.test.ts', text: failingTest('shape') },
  secrets: { path: 'notes.txt', text: `ghp_${'a1B2'.repeat(9)}\n` },
};

test(
  'check: a seeded failure in each step exits 1 [NFR-MNT-02]',
  { concurrency: true },
  async (t) => {
    assert.deepEqual(Object.keys(seeds), steps);
    await Promise.all(
      Object.entries(seeds).map(([step, seed]) =>
        t.test(step, async (t) => {
          const repo = throwawayRepo(t);
          repo.write(seed.path, seed.text);
          const { code, output } = await repo.node('tools/check/main.ts');
          assert.equal(code, 1, output);
          for (const each of steps) {
            const verdict = each === step ? 'FAIL' : 'PASS';
            assert.match(output, new RegExp(`^${verdict} ${each} \\d`, 'm'), output);
          }
          // A failed test is named with its file, whatever Node's own reporter would print.
          if (seed.path.endsWith('.test.ts')) {
            assert.match(output, /^failed: (sample|shape)$/m, output);
            assert.match(output, new RegExp(`^ {2}file: .*${seed.path}$`, 'm'), output);
            assert.match(output, /seeded/, output);
            assert.match(output, /^tests: \d+, failed: 1$/m, output);
          }
          assert.match(output, /^fix: \S/m);
          assert.equal(existsSync(join(repo.dir, '.git/check-passed')), false);
        }),
      ),
    );
  },
);

test('check: prints the seconds of each step and the total [NFR-MNT-09]', async (t) => {
  const repo = throwawayRepo(t);
  const { code, output } = await repo.node('tools/check/main.ts');
  assert.equal(code, 0, output);
  const timed =
    output.match(/^(PASS \w+|total) \d+\.\d+s$/gm)?.map((line) => line.split(' ')) ?? [];
  assert.deepEqual(
    timed.map((words) => words.at(-2)),
    [...steps, 'total'],
    output,
  );
});

test('check: the stamp is the tree of a clean pass; uncommitted changes leave none', async (t) => {
  const repo = throwawayRepo(t);
  const stamp = join(repo.dir, '.git/check-passed');
  repo.write('notes.txt', 'A note.\n');

  const dirty = await repo.node('tools/check/main.ts');
  assert.equal(dirty.code, 0, dirty.output);
  assert.match(dirty.output, /commit, then run .* again before pushing/);
  assert.equal(existsSync(stamp), false);

  repo.mustGit('add', '--all');
  repo.mustGit('commit', '--quiet', '--message', 'Add a note');
  const clean = await repo.node('tools/check/main.ts');
  assert.equal(clean.code, 0, clean.output);
  assert.equal(readFileSync(stamp, 'utf8').trim(), repo.mustGit('rev-parse', 'HEAD^{tree}'));
});

test('check: by default only the packages of changed files are tested; --all tests every one', async (t) => {
  const repo = throwawayRepo(t, {
    'tools/one/one.test.ts': passingTest,
    'tools/two/two.test.ts': failingTest('two'),
  });
  repo.write('tools/one/data.json', '{}\n');

  const changed = await repo.node('tools/check/main.ts');
  assert.equal(changed.code, 0, changed.output);
  const all = await repo.node('tools/check/main.ts', '--all');
  assert.equal(all.code, 1, all.output);
  assert.match(all.output, /^FAIL tests/m);
});

test('check: --fix writes what format can fix, then checks again', async (t) => {
  const repo = throwawayRepo(t);
  repo.write('notes.json', '{"a":\n1}\n');
  const { code, output } = await repo.node('tools/check/main.ts', '--fix');
  assert.equal(code, 0, output);
  assert.equal(readFileSync(join(repo.dir, 'notes.json'), 'utf8'), '{ "a": 1 }\n');
});

test('check: an unknown option is refused', async (t) => {
  const repo = throwawayRepo(t);
  const { code, output } = await repo.node('tools/check/main.ts', '--al');
  assert.equal(code, 2, output);
  assert.match(output, /--all.*--fix/);
});
