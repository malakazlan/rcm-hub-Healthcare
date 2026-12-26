import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as index from './index.ts';

test('key wrap: the package gives out no way to choose a salt or a nonce [ADR-021]', () => {
  assert.deepEqual(Object.keys(index).sort(), [
    'KeyWrapError',
    'rewrap',
    'unwrap',
    'wrap',
    'wrappedBy',
  ]);
  const { rewrap, unwrap, wrap, wrappedBy } = index;
  assert.deepEqual([wrap.length, unwrap.length, wrappedBy.length, rewrap.length], [3, 3, 1, 4]);
});
