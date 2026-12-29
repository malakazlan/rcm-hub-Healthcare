import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reach } from '@rcm/data';
import { createLogger } from '@rcm/logger';
import { reachability } from './reachability.ts';

/** A stand-in for the question: a pool whose connections never come back says `busy`. */
function standIn() {
  const at = { now: 1000, isFull: false, answer: { reached: true } as Reach };
  const lines: string[] = [];
  const reached = reachability(
    createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line)),
    () => Promise.resolve(at.answer),
    () => at.isFull,
    () => at.now,
  );
  return { at, lines, ...reached };
}

test('runner: a database that says nothing for 30 seconds does not work any more, or 70 while the steps have every connection [LD-204]', async () => {
  const { at, ask, lines } = standIn();
  assert.equal(await ask(), true);
  at.answer = { reached: false, why: 'busy' };
  at.now = 30_999;
  assert.equal(await ask(), true);
  at.now = 31_000;
  assert.equal(await ask(), false);
  at.isFull = true;
  assert.equal(await ask(), true);
  at.now = 70_999;
  assert.equal(await ask(), true);
  at.now = 71_000;
  assert.equal(await ask(), false);
  assert.deepEqual(lines, []);
});

test('runner: what a step was answered counts, and a question that failed counts at once [LD-204]', async () => {
  const { at, ask, answered, lines } = standIn();
  assert.equal(await ask(), true);
  at.answer = { reached: false, why: 'busy' };
  at.now = 40_000;
  assert.equal(await ask(), false);
  answered();
  assert.equal(await ask(), true);
  at.isFull = true;
  at.answer = { reached: false, why: 'ECONNREFUSED' };
  assert.equal(await ask(), false);
  answered();
  assert.equal(await ask(), false);
  assert.equal(lines.length, 1);
  at.answer = { reached: true };
  assert.equal(await ask(), true);
});
