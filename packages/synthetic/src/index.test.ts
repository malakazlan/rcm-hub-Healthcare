import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { isSynthetic, MARKER, people } from './index.ts';

const hashOf = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('synthetic: every generated person carries the marker; the same seed gives the same people [06 2.1]', (t) => {
  const refuse = (): never => {
    throw new Error('the generator depends on chance or time');
  };
  t.mock.method(Math, 'random', refuse);
  t.mock.method(Date, 'now', refuse);
  const list = people(1, 1000);

  assert.equal(list.length, 1000);
  for (const person of list) {
    assert.ok(person.memberNumber.startsWith(MARKER));
    assert.ok(isSynthetic(person.memberNumber));
    assert.match(person.givenName, /^[A-Z][a-z]{4,}$/);
    assert.match(person.familyName, /^[A-Z][a-z]{4,}$/);
    assert.equal(new Date(person.birthDate).toISOString().slice(0, 10), person.birthDate);
  }
  assert.equal(new Set(list.map((person) => person.memberNumber)).size, 1000);

  assert.deepEqual(people(1, 1000), list);
  assert.deepEqual(people(1, 10), list.slice(0, 10));
  assert.notDeepEqual(people(2, 1000), list);
  // The same list on every machine and on every day: a change here changes all stored data.
  assert.equal(hashOf(list), '53189b450c956ed95efa376b13aa3741a38d847f521639bf7a8c4afc4dbfc528');
});

test('synthetic: only the marker and nine digits make an invented member number', () => {
  const digits = '012345678';
  assert.equal(MARKER, 'ZZSYN');
  assert.equal(isSynthetic(`${MARKER}${digits}`), true);
  for (const wrong of [
    '',
    MARKER,
    digits,
    `${MARKER}${digits}9`,
    `${MARKER}${digits.slice(1)}`,
    `${MARKER.toLowerCase()}${digits}`,
    ` ${MARKER}${digits}`,
    `${MARKER}${digits}\n`,
    `${MARKER}-${digits}`,
  ]) {
    assert.equal(isSynthetic(wrong), false, JSON.stringify(wrong));
  }
});

test('synthetic: a seed run says in one log line how many seeders it ran', () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, 'main.ts')],
    { encoding: 'utf8' },
  );
  assert.deepEqual([status, stderr], [0, '']);
  assert.match(stdout, /^\{.*"service":"seed".*"code":"seed\.done","count":0\}\n$/);
});
