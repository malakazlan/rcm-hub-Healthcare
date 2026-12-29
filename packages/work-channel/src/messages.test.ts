import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  encoded,
  longestLine,
  messageOf,
  outcomes,
  runnerWords,
  stepMessage,
  tokenOf,
  type Side,
} from './index.ts';

const id = '0193a000-0000-7000-8000-0000000000a1';
/** 32 bytes that are nobody's token, in the one way of writing them. */
const bytes = Buffer.alloc(32, 7);
const token = bytes.toString('base64');
const hello = { t: 'hello', v: 1, word: 'job_normal', kinds: ['sample.kind'], free: 4 };
const step = { t: 'step', id, token };
const end = { t: 'end', id, outcome: 'finished', free: 3 };
const beat = { t: 'beat', free: 0 };

const read = (from: Side, value: unknown): unknown => messageOf(from, JSON.stringify(value));

test('channel: each side says its own messages and no other [ADR-014, LD-204]', () => {
  for (const [from, said] of [
    ['runner', hello],
    ['runner', { ...hello, kinds: [], free: 0 }],
    ['runner', end],
    ['runner', beat],
    ['taker', step],
  ] as const) {
    assert.deepEqual(read(from, said), said);
    assert.equal(read(from === 'runner' ? 'taker' : 'runner', said), null);
  }
  assert.deepEqual(runnerWords, ['job_interactive', 'job_normal', 'job_bulk']);
  assert.deepEqual([...outcomes].sort(), [
    ...['again', 'failed', 'finished', 'gone', 'job_done', 'not_stopped', 'refused'],
    ...['removed', 'stopped', 'unknown', 'waits'],
  ]);
  for (const word of runnerWords) assert.ok(read('runner', { ...hello, word }));
  for (const outcome of outcomes) assert.ok(read('runner', { ...end, outcome }));
});

test('channel: a line that is no message of the list is none [ADR-014, LD-204]', () => {
  const wrong: [Side, unknown][] = [
    ...[null, 1, 'hello', [], [hello], {}].map((value): [Side, unknown] => ['runner', value]),
    ['runner', { ...hello, t: 'hullo' }],
    ['runner', { ...hello, t: undefined }],
    ['runner', { ...hello, more: 1 }],
    ['runner', { ...hello, v: 2 }],
    ['runner', { ...hello, v: '1' }],
    ['runner', { ...hello, v: undefined }],
    ['runner', { ...hello, word: 'job_platform' }],
    ['runner', { ...hello, word: 'import' }],
    ['runner', { ...hello, kinds: 'sample.kind' }],
    ['runner', { ...hello, kinds: ['Sample'] }],
    ['runner', { ...hello, kinds: [''] }],
    ['runner', { ...hello, kinds: undefined }],
    ...[-1, 1.5, '4', null, 1e9, undefined].flatMap((free): [Side, unknown][] => [
      ['runner', { ...hello, free }],
      ['runner', { ...end, free }],
      ['runner', { ...beat, free }],
    ]),
    ['runner', { ...beat, id }],
    ['runner', { ...end, outcome: 'done' }],
    ['runner', { ...end, id: 'a1' }],
    ['taker', { ...step, more: 1 }],
    ['taker', { ...step, t: 'stop' }],
    ...[
      ...['', 'a1', id.toUpperCase(), `${id} `, `{${id}}`, id.replaceAll('-', ''), 1, undefined],
    ].map((other): [Side, unknown] => ['taker', { ...step, id: other }]),
    ...[
      '',
      bytes.toString('hex'),
      bytes.toString('base64').slice(0, -1),
      `${token}\n`,
      Buffer.alloc(31, 7).toString('base64'),
      Buffer.alloc(33, 7).toString('base64'),
      Buffer.alloc(32, 0xff).toString('base64url'),
      // The same bytes to a reader that does not mind: its last two bits are not zero.
      `${token.slice(0, -2)}d=`,
      `${'*'.repeat(43)}=`,
      1,
      undefined,
    ].map((other): [Side, unknown] => ['taker', { ...step, token: other }]),
  ];
  for (const [from, value] of wrong) assert.equal(read(from, value), null, JSON.stringify(value));
  for (const text of ['', 'hello', '{', `${JSON.stringify(beat)}${JSON.stringify(beat)}`]) {
    assert.equal(messageOf('runner', text), null, text);
  }
  assert.equal(messageOf('runner', '{"t":"beat","free":1,"__proto__":{}}'), null);
});

test('channel: a token crosses as the bytes that it is [ADR-014]', () => {
  const said = stepMessage(id, bytes);
  assert.deepEqual(said, step);
  assert.deepEqual(tokenOf(said), bytes);
  assert.throws(() => stepMessage(id, Buffer.alloc(31)), /32 bytes/);
});

test('channel: a message is one line, and one that is too long is not sent [LD-204]', () => {
  assert.equal(encoded(beat as Parameters<typeof encoded>[0]), '{"t":"beat","free":0}\n');
  const kinds = Array.from({ length: 200 }, (_, at) => `sample.${'k'.repeat(20)}_${String(at)}`);
  const long = { ...hello, kinds } as Parameters<typeof encoded>[0];
  assert.ok(JSON.stringify(long).length > longestLine);
  assert.throws(() => encoded(long), /4096/);
  assert.equal(longestLine, 4096);
});
