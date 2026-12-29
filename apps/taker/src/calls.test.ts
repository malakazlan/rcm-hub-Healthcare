import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger } from '@rcm/logger';
import { callsTo } from './calls.ts';

test('taker: a database that takes a call and never answers does not work after 30 seconds [LD-204]', async () => {
  let now = 1000;
  const calls = callsTo(
    createLogger({ service: 'test', build: 'dev' }, () => undefined),
    () => now,
  );
  assert.equal(calls.isAnswered(), false);
  await calls.ask('queue.sweep', () => Promise.resolve(0), 0);
  assert.equal(calls.isAnswered(), true);
  void calls.ask('queue.sweep', () => new Promise<number>(() => undefined), 0);
  now = 30_999;
  assert.equal(calls.isAnswered(), true);
  now = 31_000;
  assert.equal(calls.isAnswered(), false);
});
