import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase } from './index.ts';

const server = startServer();
after(() => {
  server.stop();
});

test('fixtures: the kinds of step of a test come in through the step of a release [ADR-014]', async () => {
  const database = await productDatabase(server);
  const kind = {
    code: 'sample.kind',
    of: 'firm',
    class: 'normal',
    runtime: 'none',
    role: 'job_normal',
    maxCrashes: 5,
    maxFailures: 3,
    purposeFrom: 'job',
    ownerTable: 'sample.page',
    ownerKey: 'page_key',
  };
  const held = (): string =>
    server.sql(database, 'SELECT code, of, max_crashes FROM queue.step_kind ORDER BY code');
  const none = { operations: [], actions: [] };
  await bringRows(server, database, { ...none, stepKinds: [kind] });
  assert.equal(held(), 'sample.kind|firm|5');
  // As a release: what the list does not hold goes. A test without kinds names none.
  await bringRows(server, database, none);
  assert.equal(held(), '');
  await assert.rejects(
    bringRows(server, database, { ...none, stepKinds: [{ ...kind, role: 'rcm_application' }] }),
    /step kind 1: its role is not/,
  );
});
