import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as index from './index.ts';
import { definePurposes } from './purpose.ts';
import { checked, hashOf, purpose, version } from './test-support/samples.ts';
import { keys } from './test-support/vectors.ts';

test('keyed hash: the package gives out its own list and no way to make another [ADR-053]', () => {
  assert.deepEqual(Object.keys(index).sort(), [
    'hashOf',
    'hashesOf',
    'isHashOf',
    'purpose',
    'shortOf',
    'shortsOf',
    'versionOf',
  ]);
});

test('keyed hash: the package hashes for no purpose of another list [ADR-053]', () => {
  const values = { value: 'INVENTED-0001' };
  const [sample] = checked(purpose('sample_text', version({ value: 'text' })));
  assert.ok(sample);
  const stored = hashOf(sample, keys, values);
  assert.equal(stored.length, 33);
  const own = definePurposes([sample]);
  assert.ok(own.ok);
  for (const other of [sample, own.find('sample_text') ?? assert.fail(), { ...sample }]) {
    for (const act of [
      () => index.hashOf(other, keys, values),
      () => index.hashesOf(other, keys, values),
      () => index.shortOf(other, keys, values),
      () => index.shortsOf(other, keys, values),
      () => index.isHashOf(stored, other, keys, values),
    ]) {
      assert.throws(act, /^TypeError: purpose: not one of the list$/);
    }
  }
  assert.throws(
    () => index.purpose('sample_text'),
    /^TypeError: purpose: no such name in the list$/,
  );
});
