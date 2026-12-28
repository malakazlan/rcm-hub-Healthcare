import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dealTests, heavy } from './deal-tests.ts';
import { repoFiles } from './scope.ts';
import { realRoot } from './test-support/throwaway-repo.ts';

const deal = (total: number, ...given: [files: string[], weights?: [string, number][]]) =>
  Array.from({ length: total }, (_, at) =>
    dealTests({ index: at + 1, total }, given[0], given[1] ?? [], 3),
  );

test('check: the heavy files go one at a time to the shard with the least, and shard 1 begins with its other steps [NFR-MNT-09]', () => {
  const weights: [string, number][] = [
    ['h', 9],
    ['g', 5],
    ['f', 4],
    ['e', 3],
  ];
  // Loads 3 and 0; h to 2 (9), g to 1 (8), f to 1 (12), e to 2 (12).
  assert.deepEqual(deal(2, ['e', 'f', 'g', 'h'], weights), [
    ['g', 'f'],
    ['h', 'e'],
  ]);
  // Loads 3, 0 and 0; h to 2 (9), g to 3 (5), f to 1 (7), e to 3 (8).
  assert.deepEqual(deal(3, ['e', 'f', 'g', 'h'], weights), [['f'], ['h'], ['g', 'e']]);
});

test('check: the other files are dealt in turn by their path, whatever the order they come in', () => {
  assert.deepEqual(deal(3, ['d', 'b', 'a', 'e', 'c']), [['a', 'd'], ['b', 'e'], ['c']]);
  const weights: [string, number][] = [['c', 9]];
  assert.deepEqual(deal(2, ['d', 'b', 'a', 'e', 'c'], weights), [
    ['a', 'd'],
    ['c', 'b', 'e'],
  ]);
});

test('check: a heavy file that is not there is dealt to nobody and weighs nothing', () => {
  const weights: [string, number][] = [
    ['gone', 9],
    ['b', 5],
  ];
  assert.deepEqual(deal(2, ['a', 'b'], weights), [['a'], ['b']]);
});

test('check: each heavy file is a test file of the repository, once, the slowest first [NFR-MNT-09]', () => {
  const tests = repoFiles(realRoot).filter(
    (path) => path.endsWith('.test.ts') && !path.startsWith('tools/structure/'),
  );
  const paths = heavy.map(([path]) => path);
  assert.ok(paths.length > 0);
  assert.deepEqual(
    paths.filter((path) => !tests.includes(path)),
    [],
    'a test file that moved or went: correct the list in tools/check/deal-tests.ts',
  );
  assert.equal(new Set(paths).size, paths.length);
  const seconds = heavy.map(([, weight]) => weight);
  assert.deepEqual(
    seconds,
    [...seconds].sort((a, b) => b - a),
  );
  assert.ok(seconds.every((weight) => Number.isInteger(weight) && weight > 0));
});
