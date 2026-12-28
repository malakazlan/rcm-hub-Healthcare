import assert from 'node:assert/strict';
import type { writeSync } from 'node:fs';
import { test } from 'node:test';
import { writeOutput } from './sink.ts';

test('key service: a line that is not written, or not whole, is told before the key goes [NFR-KEY-05]', () => {
  const asked: unknown[] = [];
  const taking = (count: (length: number) => number): typeof writeSync =>
    ((file: number, bytes: Buffer) => {
      asked.push([file, bytes.toString()]);
      return count(bytes.length);
    }) as typeof writeSync;
  writeOutput(
    'a line ü\n',
    taking((length) => length),
  );
  assert.deepEqual(asked, [[1, 'a line ü\n']]);
  assert.throws(() => {
    writeOutput(
      'a line\n',
      taking((length) => length - 1),
    );
  }, /did not take all of it/);
  assert.throws(() => {
    writeOutput('a line\n', () => {
      throw new Error('EPIPE');
    });
  }, /EPIPE/);
});
