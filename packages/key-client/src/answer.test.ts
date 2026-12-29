import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import * as answers from './answer.ts';
import { NoAnswer } from './no-answer.ts';

const reference = '0193a000-0000-7000-8000-000000000071';
const text = (key: Buffer): string => key.toString('base64');
/** The name of the request that every answer here is to. */
const id = 'a-call-of-the-tests-00';
const named = (value: object): string => JSON.stringify({ ...value, id });
const bodyOf = (value: object): Buffer => Buffer.from(named(value));
const [readMade, readLeafKeys, readNewKey, readOpenedKey] = [
  (body: Buffer) => answers.readMade(body, id),
  (body: Buffer) => answers.readLeafKeys(body, id),
  (body: Buffer) => answers.readNewKey(body, id),
  (body: Buffer) => answers.readOpenedKey(body, id),
];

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
  const good = named({ ok: true, key });
  /** Letters whose last holds bits that no key of 32 bytes has. */
  const loose = `${key.slice(0, 42)}B=`;
  const opened: [what: string, body: string][] = [
    ['nothing', ''],
    ['cut short', good.slice(0, -1)],
    ['cut in the key', good.slice(0, good.indexOf(key) + 30)],
    ['cut after the key', `{"ok":true,"key":"${key}`],
    ['a space', good.replace(',', ', ')],
    ['a line more', `${good}\n`],
    ['a list', `[${good}]`],
    ['null', 'null'],
    ['no key', named({ ok: true })],
    ['no ok', named({ key })],
    ['ok is a word', named({ ok: 'true', key })],
    ['one member more', named({ ok: true, key, more: 1 })],
    ['a member named by the runtime', `{"ok":true,"key":"${key}","__proto__":{},"id":"${id}"}`],
    ['two keys', `{"ok":true,"key":"${key}","key":"${key}","id":"${id}"}`],
    ['two of ok', `{"ok":false,"ok":true,"key":"${key}","id":"${id}"}`],
    ['a key in another member', named({ ok: true, key: { key } })],
    ['43 letters', named({ ok: true, key: key.slice(1) })],
    ['45 letters', named({ ok: true, key: `A${key}` })],
    ['no base64', named({ ok: true, key: `!${key.slice(1)}` })],
    ['base64 of an address', named({ ok: true, key: `-${key.slice(1)}` })],
    ['no sign at the end', named({ ok: true, key: `${key.slice(0, 43)}A` })],
    ['bits over', named({ ok: true, key: loose })],
    ['our own blank', named({ ok: true, key: '0'.padStart(44, '.') })],
    ['a key of no text', named({ ok: true, key: null })],
    ['a member with an escape', good.replace('"key"', '"k\\u0065y"')],
    ['a refusal with a key', named({ ok: false, reason: 'not_found', key })],
    ['a refusal of no word', named({ ok: false })],
    ['a refusal of a strange word', named({ ok: false, reason: 'later' })],
    ['a refusal of an inherited word', named({ ok: false, reason: 'constructor' })],
    ['the request was bad', named({ ok: false, reason: 'bad_request' })],
    ['a reference without exists', named({ ok: false, reason: 'destroyed', reference })],
    ['a reference that is none', named({ ok: false, reason: 'exists', reference: 'x' })],
    ['the answer to another request', named({ ok: true, reference, key })],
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

test('key client: an answer that does not name its request is none, and is told apart [LD-208]', () => {
  const key = text(randomBytes(32));
  const half = { newest: 1, keys: [{ version: 1, key }] };
  type Said = { ok: boolean; reason?: string } & Record<string, unknown>;
  const goods: [read: (body: Buffer, id: string) => { ok: boolean }, answer: Said][] = [
    [answers.readMade, { ok: true }],
    [answers.readLeafKeys, { ok: true, data: half, hash: half }],
    [answers.readNewKey, { ok: true, reference, key }],
    [answers.readOpenedKey, { ok: true, key }],
    ...[answers.readMade, answers.readOpenedKey].flatMap((read) =>
      ['not_allowed', 'not_found', 'exists', 'destroyed', 'unavailable'].map(
        (reason): [typeof read, Said] => [read, { ok: false, reason }],
      ),
    ),
  ];
  const throws = (what: string, read: () => unknown, code: string): void => {
    assert.throws(read, (error) => {
      assert.ok(error instanceof NoAnswer, what);
      assert.equal(error.code, code, what);
      // Neither name is told: the line has the firm.
      assert.ok(!inspect(error, { showHidden: true }).includes(id), what);
      return true;
    });
  };
  for (const [read, answer] of goods) {
    const what = JSON.stringify(answer);
    // Wherever it stands.
    for (const body of [named(answer), JSON.stringify({ id, ...answer })]) {
      assert.equal(read(Buffer.from(body), id).ok, answer.ok, what);
    }
    const others = ['', id.slice(1), `${id}0`, id.toUpperCase(), `${id.slice(0, -1)}1`, 22, null];
    for (const other of [...others, [id], { id }]) {
      const body = Buffer.from(JSON.stringify({ ...answer, id: other }));
      throws(`${what} ${JSON.stringify(other)}`, () => read(body, id), 'key_client.wrong_id');
    }
    const twice = `${named(answer).slice(0, -1)},"id":"${id}"}`;
    throws(what, () => read(Buffer.from(twice), id), 'key_client.defect');
    if (answer.reason === 'not_allowed') continue;
    throws(what, () => read(Buffer.from(JSON.stringify(answer)), id), 'key_client.wrong_id');
  }
});

test('key client: the one answer that is believed without a name takes keys away and gives none [LD-208, ADR-021]', () => {
  const key = text(randomBytes(32));
  // The door says it before it reads the body: to a name that is not in its table.
  const reads = [answers.readMade, answers.readLeafKeys, answers.readNewKey, answers.readOpenedKey];
  for (const read of reads) {
    const body = Buffer.from('{"ok":false,"reason":"not_allowed"}');
    assert.deepEqual(read(body, id), { ok: false, reason: 'not_allowed' });
    for (const wrong of [
      { ok: true, reason: 'not_allowed' },
      { ok: false, reason: 'not_allowed', reference },
      { ok: false, reason: 'not_allowed', key },
      { ok: false, reason: 'not_allowed', id: null },
      { ok: false, reason: 'bad_request' },
      { ok: false },
    ]) {
      assert.throws(() => read(Buffer.from(JSON.stringify(wrong)), id), NoAnswer);
    }
  }
});
