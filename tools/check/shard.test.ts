import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repoFiles } from './scope.ts';
import { realRoot, throwawayRepo } from './test-support/throwaway-repo.ts';

const passing = `import { test } from 'node:test';\n\ntest('passes', () => undefined);\n`;
const failing = passing.replace(
  '() => undefined',
  () => "() => Promise.reject(new Error('seeded'))",
);
/** A test that writes down its own path, so that what ran is read and not computed. */
const recorded = (path: string): string =>
  `import { appendFileSync } from 'node:fs';\nimport { test } from 'node:test';\n\n` +
  `test('runs', () => {\n  appendFileSync('.git/ran', '${path}\\n');\n});\n`;

const withoutSeconds = (output: string): string => output.replace(/\d+\.\d+s$/gm, 'Ns');
const noWarnings = { 'versions.json': '{}\n' };

test('check: --all without --shard runs every step, prints nothing more and leaves the stamp [NFR-MNT-02]', async (t) => {
  const repo = throwawayRepo(t, { ...noWarnings, 'tools/one/one.test.ts': passing });
  const { code, output } = await repo.node('tools/check/main.ts', '--all');
  assert.equal(code, 0, output);
  assert.equal(
    withoutSeconds(output),
    'PASS format Ns\nPASS lint Ns\nPASS types Ns\nPASS tests Ns\nPASS structure Ns\n' +
      'PASS secrets Ns\ntotal Ns\n',
  );
  assert.equal(
    readFileSync(join(repo.dir, '.git/check-passed'), 'utf8'),
    `${repo.mustGit('rev-parse', 'HEAD^{tree}')}\n`,
  );
});

test('check: shard 1 runs all steps, another one the tests only, and neither leaves a stamp [NFR-MNT-02]', async (t) => {
  // In the order of their names: the first and the third are of shard 1, the second of shard 2.
  const repo = throwawayRepo(t, {
    ...noWarnings,
    'tools/one/one.test.ts': passing,
    'tools/two/two.test.ts': failing,
  });
  const first = await repo.node('tools/check/main.ts', '--all', '--shard', '1/2');
  assert.equal(first.code, 0, first.output);
  assert.equal(
    withoutSeconds(first.output),
    'PASS format Ns\nPASS lint Ns\nPASS types Ns\nPASS tests Ns\nPASS structure Ns\n' +
      'PASS secrets Ns\ntotal Ns\nshard 1/2 is a part of the check: no stamp is written\n',
  );

  const failed = await repo.node('tools/check/main.ts', '--all', '--shard', '2/2');
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /^FAIL tests/m);
  assert.match(failed.output, /shard 2\/2 is a part of the check: no stamp is written\n$/);

  repo.write('tools/two/two.test.ts', passing);
  repo.mustGit('add', '--all');
  repo.mustGit('commit', '--quiet', '--message', 'Pass');
  const second = await repo.node('tools/check/main.ts', '--all', '--shard=2/2');
  assert.equal(second.code, 0, second.output);
  assert.equal(
    withoutSeconds(second.output),
    'shard 2/2 runs the tests only: format, lint, types, structure, secrets are left to shard 1\n' +
      'PASS tests Ns\ntotal Ns\nshard 2/2 is a part of the check: no stamp is written\n',
  );
  assert.equal(existsSync(join(repo.dir, '.git/check-passed')), false);
});

test('check: the two shards together run every test file of the repository once [NFR-MNT-02]', async (t) => {
  const files = repoFiles(realRoot).filter((path) => path.endsWith('.test.ts'));
  const repo = throwawayRepo(
    t,
    Object.fromEntries(files.map((path) => [path, recorded(path)] as const)),
  );
  const ran = async (shard: string): Promise<string[]> => {
    repo.write('.git/ran', '');
    const { output } = await repo.node('tools/check/main.ts', '--all', '--shard', shard);
    assert.match(output, /^PASS tests/m, output);
    return readFileSync(join(repo.dir, '.git/ran'), 'utf8').trim().split('\n');
  };
  const [first, second] = [await ran('1/2'), await ran('2/2')];
  assert.deepEqual([...first, ...second].sort(), [...files].sort());

  const isStructure = (path: string): boolean => path.startsWith('tools/structure/');
  assert.equal(second.some(isStructure), false, 'the structure step is of shard 1');
  const difference = first.filter((path) => !isStructure(path)).length - second.length;
  assert.ok(difference === 0 || difference === 1, `${String(difference)} files apart`);
});

test('check: a shard without a test file fails', async (t) => {
  const repo = throwawayRepo(t, { 'tools/one/one.test.ts': passing });
  const { code, output } = await repo.node('tools/check/main.ts', '--all', '--shard', '2/2');
  assert.equal(code, 1, output);
  assert.match(output, /^FAIL tests [\d.]+s\nno test file is in shard 2\/2$/m, output);
});

test('check: a --shard that is not <k>/<n>, given once and with --all, is refused', async (t) => {
  const repo = throwawayRepo(t);
  for (const args of [
    ['--shard', '1/2'],
    ['--fix', '--shard', '1/2'],
    ...[
      '0/2',
      '3/2',
      '1/0',
      '1/9',
      '9/9',
      'a/b',
      '1/2/3',
      '1',
      '1/',
      '/2',
      '',
      ' 1/2',
      '1/2\n',
    ].map((shard) => ['--all', '--shard', shard]),
    ...['01/2', '1.0/2', '+1/2', '1 / 2', '-1/2'].map((shard) => ['--all', `--shard=${shard}`]),
    ['--all', '--shard'],
    ['--all', '--shard', '1/2', '--shard', '2/2'],
    ['--all', '--shard', '1/2', '--shard', '1/2'],
  ]) {
    const { code, output } = await repo.node('tools/check/main.ts', ...args);
    assert.equal(code, 2, `${JSON.stringify(args)}: ${output}`);
    assert.equal(output, 'usage: pnpm check [--all [--shard <k>/<n>]] [--fix]\n');
  }
});
