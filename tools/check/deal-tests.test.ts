import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dealTests, heavy } from './deal-tests.ts';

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
    { heavy: ['g', 'f'], others: [] },
    { heavy: ['h', 'e'], others: [] },
  ]);
  // Loads 3, 0 and 0; h to 2 (9), g to 3 (5), f to 1 (7), e to 3 (8).
  assert.deepEqual(deal(3, ['e', 'f', 'g', 'h'], weights), [
    { heavy: ['f'], others: [] },
    { heavy: ['h'], others: [] },
    { heavy: ['g', 'e'], others: [] },
  ]);
});

test('check: the other files are dealt in turn by their path, whatever the order they come in', () => {
  assert.deepEqual(deal(3, ['d', 'b', 'a', 'e', 'c']), [
    { heavy: [], others: ['a', 'd'] },
    { heavy: [], others: ['b', 'e'] },
    { heavy: [], others: ['c'] },
  ]);
  const weights: [string, number][] = [['c', 9]];
  assert.deepEqual(deal(2, ['d', 'b', 'a', 'e', 'c'], weights), [
    { heavy: [], others: ['a', 'd'] },
    { heavy: ['c'], others: ['b', 'e'] },
  ]);
});

test('check: a heavy file that is not there is dealt to nobody and weighs nothing', () => {
  const weights: [string, number][] = [
    ['gone', 9],
    ['b', 5],
  ];
  assert.deepEqual(deal(2, ['a', 'b'], weights), [
    { heavy: [], others: ['a'] },
    { heavy: ['b'], others: [] },
  ]);
});

test('check: the list of the heavy files names each once, the slowest first [NFR-MNT-09]', () => {
  const paths = heavy.map(([path]) => path);
  assert.equal(new Set(paths).size, paths.length);
  const seconds = heavy.map(([, weight]) => weight);
  assert.deepEqual(
    seconds,
    [...seconds].sort((a, b) => b - a),
  );
  assert.ok(seconds.every((weight) => Number.isInteger(weight) && weight > 0));
});
