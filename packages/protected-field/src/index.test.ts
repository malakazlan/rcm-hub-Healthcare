import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as index from './index.ts';

test('protected field: the package gives out no way to choose a salt or a nonce [ADR-021]', () => {
  assert.deepEqual(Object.keys(index).sort(), [
    'ProtectedFieldError',
    'keyVersionOf',
    'protect',
    'protectText',
    'reveal',
    'revealText',
  ]);
  // Nor under a name of the list: none of them takes more than its own arguments.
  assert.deepEqual(
    [index.protect, index.protectText, index.reveal, index.revealText, index.keyVersionOf].map(
      (one) => one.length,
    ),
    [4, 4, 3, 3, 1],
  );
});
