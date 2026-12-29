import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { startProgram, waitFor } from './program.ts';

const sample = join(import.meta.dirname, 'test-support', 'sample-program.ts');
const isThere = (pid: number): boolean => spawnSync('kill', ['-0', String(pid)]).status === 0;

test('program: it is told its settings alone, is heard, and ends as it is asked', async (t) => {
  process.env.OF_THE_TEST = 'x';
  t.after(() => delete process.env.OF_THE_TEST);
  const one = startProgram(t, sample, { SAID: 'a line' });
  await waitFor('its line', () => one.output().includes('\n'));
  assert.equal(one.output(), 'a line undefined\n');
  assert.equal(one.isOver(), false);
  one.signal('SIGTERM');
  assert.equal(await one.ended, 7);
  assert.equal(one.isOver(), true);
});

test('program: one that a test leaves is ended with the test, a stopped one too', async (t) => {
  let pid = 0;
  await t.test('a test that ends', async (inner) => {
    const one = startProgram(inner, sample, { SAID: 'here' });
    ({ pid } = one);
    await waitFor('its line', () => one.output() !== '');
    one.signal('SIGSTOP');
  });
  assert.notEqual(pid, 0);
  assert.equal(isThere(pid), false);
  await assert.rejects(
    waitFor('nothing', () => false, 0.05),
    /nothing: not within 0.05 s/,
  );
});
