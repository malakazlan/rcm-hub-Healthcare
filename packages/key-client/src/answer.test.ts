import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { readLeafKeys, readMade, readNewKey, readOpenedKey } from './answer.ts';
import { NoAnswer } from './no-answer.ts';

const reference = '0193a000-0000-7000-8000-000000000071';
const text = (key: Buffer): string => key.toString('base64');
const bodyOf = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

test('key client: every version of both keys is read, whatever stands first [ADR-021, NFR-KEY-09]', () => {
  const [data, older, hash] = [randomBytes(32), randomBytes(32), randomBytes(32)];
  // The first and the last letter of the alphabet, and a key whose last letters are `/8=`.
  const ones = Buffer.alloc(32, 0xff);
  const body = bodyOf({
    hash: { newest: 1, keys: [{ version: 1, key: text(hash) }] },
    data: {
      newest: 4,
      keys: [
        { key: text(older), version: 1 },
        { version: 3, key: text(ones) },
        { version: 4, key: text(data) },
      ],
    },
    ok: true,
  });
  const read = readLeafKeys(body);
  assert.ok(read.ok);
  assert.deepEqual([read.data.newest, read.hash.newest], [4, 1]);
  assert.deepEqual([...read.data.keys.keys()], [1, 3, 4]);
  assert.deepEqual(
    [...read.data.keys.values(), ...read.hash.keys.values()].map((key) => key.export()),
    [older, ones, data, hash],
  );
});

test('key client: the letters of a key are overwritten before the rest is read as text [NFR-KEY-09]', (t) => {
  const key = randomBytes(32);
  const seen: string[] = [];
  const parse = JSON.parse.bind(JSON);
  t.mock.method(JSON, 'parse', (value: string) => {
    seen.push(value);
    return parse(value) as unknown;
  });
  const alloc = t.mock.method(Buffer, 'alloc');
  const body = bodyOf({ ok: true, reference, key: text(key) });
  const read = readNewKey(body);
  assert.ok(read.ok);
  assert.equal(read.reference, reference);
  assert.deepEqual(read.key.export(), key);
  assert.equal(seen.length, 1);
  for (const one of [...seen, body.toString('latin1'), inspect(read, { showHidden: true })]) {
    assert.ok(!one.includes(text(key).slice(0, 8)));
    assert.ok(!one.includes(key.toString('hex').slice(0, 16)));
  }
  // The decoded key too.
  const made = alloc.mock.calls.map(({ result }) => result).filter((one) => one?.length === 32);
  assert.equal(made.length, 1);
  assert.ok(made[0]?.every((byte) => byte === 0));
});

test('key client: a refusal is the word of the door [ADR-021]', () => {
  for (const reason of ['not_allowed', 'not_found', 'exists', 'destroyed', 'unavailable']) {
    for (const read of [readMade, readLeafKeys, readNewKey, readOpenedKey]) {
      assert.deepEqual(read(bodyOf({ ok: false, reason })), { ok: false, reason });
    }
  }
  const exists = { ok: false, reason: 'exists', reference };
  assert.deepEqual(readNewKey(bodyOf(exists)), exists);
  assert.deepEqual(readMade(bodyOf({ ok: true })), { ok: true });
});

test('key client: what is not exactly an answer of the door is none [ADR-021, NFR-KEY-09]', (t) => {
  const key = text(randomBytes(32));
  const own = { version: 1, key };
  const half = { newest: 1, keys: [own] };
  const good = JSON.stringify({ ok: true, key });
  /** Letters whose last holds bits that no key of 32 bytes has. */
  const loose = `${key.slice(0, 42)}B=`;
  const opened: [what: string, body: string][] = [
    ['nothing', ''],
    ['cut short', good.slice(0, -1)],
    ['cut in the key', good.slice(0, -10)],
    ['cut after the key', `{"ok":true,"key":"${key}`],
    ['a space', good.replace(',', ', ')],
    ['a line more', `${good}\n`],
    ['a list', `[${good}]`],
    ['null', 'null'],
    ['no key', '{"ok":true}'],
    ['no ok', JSON.stringify({ key })],
    ['ok is a word', JSON.stringify({ ok: 'true', key })],
    ['one member more', JSON.stringify({ ok: true, key, more: 1 })],
    ['a member named by the runtime', `{"ok":true,"key":"${key}","__proto__":{}}`],
    ['two keys', `{"ok":true,"key":"${key}","key":"${key}"}`],
    ['two of ok', `{"ok":false,"ok":true,"key":"${key}"}`],
    ['a key in another member', JSON.stringify({ ok: true, key: { key } })],
    ['43 letters', JSON.stringify({ ok: true, key: key.slice(1) })],
    ['45 letters', JSON.stringify({ ok: true, key: `A${key}` })],
    ['no base64', JSON.stringify({ ok: true, key: `!${key.slice(1)}` })],
    ['base64 of an address', JSON.stringify({ ok: true, key: `-${key.slice(1)}` })],
    ['no sign at the end', JSON.stringify({ ok: true, key: `${key.slice(0, 43)}A` })],
    ['bits over', JSON.stringify({ ok: true, key: loose })],
    ['our own blank', JSON.stringify({ ok: true, key: '0'.padStart(44, '.') })],
    ['a key of no text', '{"ok":true,"key":null}'],
    ['a member with an escape', good.replace('"key"', '"k\\u0065y"')],
    ['a refusal with a key', JSON.stringify({ ok: false, reason: 'not_found', key })],
    ['a refusal of no word', '{"ok":false}'],
    ['a refusal of a strange word', '{"ok":false,"reason":"later"}'],
    ['a refusal of an inherited word', '{"ok":false,"reason":"constructor"}'],
    ['the request was bad', '{"ok":false,"reason":"bad_request"}'],
    ['a reference without exists', JSON.stringify({ ok: false, reason: 'destroyed', reference })],
    ['a reference that is none', '{"ok":false,"reason":"exists","reference":"x"}'],
    ['the answer to another request', JSON.stringify({ ok: true, reference, key })],
  ];
  const leaf: [what: string, data: unknown][] = [
    ['no versions', { newest: 1, keys: [] }],
    ['no list', { newest: 1, keys: own }],
    ['no newest', { keys: [own] }],
    ['the newest is not there', { newest: 2, keys: [own] }],
    ['a version twice', { newest: 1, keys: [own, own] }],
    ['versions out of order', { newest: 1, keys: [{ version: 2, key }, own] }],
    ['version nought', { newest: 0, keys: [{ version: 0, key }] }],
    ['half a version', { newest: 1.5, keys: [{ version: 1.5, key }] }],
    ['a version as text', { newest: '1', keys: [{ version: '1', key }] }],
    ['more in a version', { newest: 1, keys: [{ ...own, more: 1 }] }],
    ['a version without its key', { newest: 1, keys: [{ version: 1 }] }],
    ['more in a half', { ...half, more: 1 }],
    ['nothing', null],
  ];
  const parse = t.mock.method(JSON, 'parse');
  const isNone = (what: string, read: () => unknown): void => {
    assert.throws(read, (error) => {
      assert.ok(error instanceof NoAnswer, what);
      assert.equal(error.code, 'key_client.defect', what);
      assert.ok(!inspect(error, { showHidden: true }).includes(key.slice(1, 20)), what);
      return true;
    });
    // Nor was a text made of the key on the way.
    for (const { arguments: given } of parse.mock.calls) {
      assert.ok(!given[0].includes(key.slice(1, 20)), what);
    }
  };
  assert.ok(readOpenedKey(Buffer.from(good)).ok);
  for (const [what, body] of opened) isNone(what, () => readOpenedKey(Buffer.from(body)));
  assert.ok(readLeafKeys(bodyOf({ ok: true, data: half, hash: half })).ok);
  isNone('only one half', () => readLeafKeys(bodyOf({ ok: true, data: half })));
  for (const [what, data] of leaf) {
    isNone(what, () => readLeafKeys(bodyOf({ ok: true, data, hash: half })));
  }
  isNone('a reference that is none', () =>
    readNewKey(bodyOf({ ok: true, reference: reference.toUpperCase().replace('0', 'X'), key })),
  );
});
