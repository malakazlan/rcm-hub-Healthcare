import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { bytesOf } from './answer.ts';
import type { Response } from './service.ts';

const reference = '0193a000-0000-7000-8000-000000000001';
const isNought = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

test('key service: an answer is the JSON of the core, with each key as base64 [LD-187]', () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(() => randomBytes(32)) as [Buffer, Buffer, Buffer, Buffer];
  const [ta, tb, tc, td] = [a, b, c, d].map((key) => key.toString('base64'));
  // The kinds in the order in which the table grants them, whichever that is.
  const answer: Response = {
    ok: true,
    hash: { newest: 1, keys: [{ version: 1, key: a }] },
    data: {
      newest: 3,
      keys: [
        { version: 1, key: b },
        { version: 3, key: c },
      ],
    },
  };
  const bytes = bytesOf(answer);
  assert.equal(
    bytes.toString(),
    `{"ok":true,"hash":{"newest":1,"keys":[{"version":1,"key":"${String(ta)}"}]},` +
      `"data":{"newest":3,"keys":[{"version":1,"key":"${String(tb)}"},` +
      `{"version":3,"key":"${String(tc)}"}]}}`,
  );
  assert.equal(
    bytesOf({ ok: true, reference, key: d }).toString(),
    `{"ok":true,"reference":"${reference}","key":"${String(td)}"}`,
  );
  // Its memory is its own, and not a part of what other texts are made in.
  assert.equal(bytes.buffer.byteLength, bytes.length);
  for (const key of [a, b, c, d]) assert.ok(isNought(key), 'a key is left');

  // Every value that six bits can have, and the ends of a byte.
  for (const key of [
    Buffer.alloc(32, 255),
    Buffer.from(Array.from({ length: 32 }, (_, i) => i * 8)),
  ]) {
    const wanted = key.toString('base64');
    assert.ok(bytesOf({ ok: true, key }).includes(`"${wanted}"`), wanted);
  }
  assert.equal(
    bytesOf({ ok: false, reason: 'exists', reference }).toString(),
    `{"ok":false,"reason":"exists","reference":"${reference}"}`,
  );
  // With the name of its request, when that has one.
  const id = 'a-call-of-the-tests-00';
  const e = randomBytes(32);
  const te = e.toString('base64');
  assert.equal(
    bytesOf({ ok: true, key: e }, id).toString(),
    `{"ok":true,"key":"${te}","id":"${id}"}`,
  );
});

test('key service: an answer with a key of another length is none, and nothing of it is left [NFR-KEY-09]', (t) => {
  const alloc = t.mock.method(Buffer, 'alloc');
  for (const length of [0, 31, 33]) {
    const [whole, other] = [randomBytes(32), randomBytes(length)];
    assert.throws(
      () =>
        bytesOf({
          ok: true,
          data: { newest: 2, keys: [whole, other].map((key, at) => ({ version: at + 1, key })) },
        }),
      { message: 'a key is not of 32 bytes' },
    );
    assert.ok(isNought(whole) && isNought(other));
    // The text that held the first of them already.
    const text = alloc.mock.calls.at(-1)?.result;
    assert.ok(text && text.length > 100 && isNought(text));
  }
});
