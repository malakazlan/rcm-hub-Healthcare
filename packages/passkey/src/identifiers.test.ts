import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newChallenge, sameCredential } from './index.ts';

test('passkey: a challenge is 32 bytes from the system, another one each time [SR-P1-019]', () => {
  const drawn = Array.from({ length: 1000 }, newChallenge);
  for (const challenge of drawn) {
    // 32 bytes are 43 characters of base64url, and the padding is left out.
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    const bytes = Buffer.from(challenge, 'base64url');
    assert.equal(bytes.length, 32);
    assert.equal(bytes.toString('base64url'), challenge);
  }
  assert.equal(new Set(drawn).size, 1000);
});

test('passkey: two passkeys are told apart by their id in its one form [FR-P1-124]', () => {
  // The bytes 1, 2, 3, 4 are AQIDBA in base64url, and AQIDBA== with padding.
  assert.ok(sameCredential('AQIDBA', 'AQIDBA'));
  assert.ok(sameCredential('AQIDBA', 'AQIDBA=='));
  assert.ok(!sameCredential('AQIDBA', 'AQIDBQ'));
  // What is not an id is the same as nothing, itself included.
  for (const wrong of ['', '=', 'AQID BA', 'AQIDBA!', 'AQIDBB', 'A', '+/+/', 'AQIDBA===']) {
    assert.ok(!sameCredential(wrong, wrong), wrong);
    assert.ok(!sameCredential(wrong, 'AQIDBA'), wrong);
  }
  const longest = Buffer.alloc(1023, 1).toString('base64url');
  assert.ok(sameCredential(longest, longest));
  const tooLong = Buffer.alloc(1024, 1).toString('base64url');
  assert.ok(!sameCredential(tooLong, tooLong));
});
