import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heavy } from '../check/deal-tests.ts';
import { gitFiles } from './repo-files.ts';

/** The paths of the list that no test file has: what the shards would no longer weigh. */
const missing = (paths: string[], files: string[]): string[] =>
  paths.filter(
    (path) =>
      !files.includes(path) || !path.endsWith('.test.ts') || path.startsWith('tools/structure/'),
  );

test('structure: each heavy test file of the check is there [NFR-MNT-09]', () => {
  const files = gitFiles('--cached', '--others', '--exclude-standard');
  const paths = heavy.map(([path]) => path);
  assert.ok(paths.length > 0);
  assert.deepEqual(
    missing(paths, files),
    [],
    'a test file that moved or went: correct the list in tools/check/deal-tests.ts',
  );

  const gone = 'packages/data/src/gone.test.ts';
  const others = ['package.json', 'tools/structure/heavy-tests.test.ts'];
  assert.deepEqual(missing([gone, ...paths, ...others], files), [gone, ...others]);
});
