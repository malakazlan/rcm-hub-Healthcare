import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogue } from '@rcm/catalogue';
import { actions } from './actions.ts';
import { operations } from './operations.ts';

test('route: every operation of the product is declared right [ADR-040]', () => {
  // The server says how many problems there are, and this which.
  const registry = catalogue(operations, actions);
  assert.deepEqual(registry.ok ? [] : registry.problems, []);
});
