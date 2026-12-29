import assert from 'node:assert/strict';
import { createHmac, createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { believe, type Judge } from './events.ts';
import type { Verdict } from './port.ts';
import { identifier, minute, noon, second } from './test-support/samples.ts';

const signingKey = createSecretKey(randomBytes(32));
const otherKey = createSecretKey(randomBytes(32));
const eventId = 'event-0000000000000000001';
const good = `{"identifier":"${identifier(1)}","state":"delivered"}`;

/** Signs as a provider would, without the code under test. */
function sign(body: string | Buffer, at = noon, key: KeyObject = signingKey): string {
  const signature = createHmac('sha256', key)
    .update(`${String(at)}.${eventId}.`)
    .update(body)
    .digest('hex');
  return `at=${String(at)},id=${eventId},signature=${signature}`;
}

/** Judges with a store of its own, and keeps the identifiers that the store was asked for. */
function judge(now = noon): Judge & { asked: string[] } {
  const asked: string[] = [];
  return {
    ...{ signingKey, asked, now: () => now },
    seen(id) {
      const answer = asked.includes(id) ? 'repeat' : 'new';
      asked.push(id);
      return Promise.resolve(answer);
    },
  };
}
const doubt = (reason: string): unknown => ({ answer: 'not_believed', reason });

test('mail: a signed event is believed once, and its repeat is not [SR-P5-13]', async () => {
  const by = judge();
  const verdict: Verdict = {
    answer: 'believed',
    event: { identifier: identifier(1), state: 'delivered', eventId, at: noon },
  };
  assert.deepEqual(await believe(Buffer.from(good), sign(good), by), verdict);
  assert.deepEqual(await believe(Buffer.from(good), sign(good), by), doubt('repeat'));
  for (const state of ['bounced_for_good', 'failed']) {
    const body = good.replace('delivered', state);
    const { answer } = await believe(Buffer.from(body), sign(body), judge());
    assert.equal(answer, 'believed', state);
  }
});

test('mail: an event with a wrong signature is not believed, and the store is not asked [SR-P5-13] [MU-P5-11]', async () => {
  const header = sign(good);
  const swapped = header.endsWith('0') ? '1' : '0';
  const wrong: [what: string, body: string, header: string][] = [
    ['another letter in the signature', good, header.slice(0, -1) + swapped],
    ['another key', good, sign(good, noon, otherKey)],
    ['another body', good.replace('delivered', 'failed'), header],
    ['another time', good, header.replace(String(noon), String(noon + 1))],
    ['another identifier', good, header.replace('0001,', '0002,')],
    // The runtime's comparison throws for two lengths.
    ['a shorter signature', good, header.slice(0, -1)],
    ['a longer one', good, `${header}0`],
    ['an empty one', good, header.replace(/signature=.*/, 'signature=')],
    // Neither its time nor its body counts: the signature is judged first.
    ['a wrong signature and an old time', good, sign(good, noon - 6 * minute, otherKey)],
    ['a wrong signature and no event', '{', sign('{', noon, otherKey)],
  ];
  for (const [what, body, given] of wrong) {
    const by = judge();
    assert.deepEqual(await believe(Buffer.from(body), given, by), doubt('signature'), what);
    assert.deepEqual(by.asked, [], what);
  }
});

test('mail: an event is believed within 5 minutes of the clock, either side, and not beyond [SR-P5-13]', async () => {
  for (const away of [-5 * minute, 5 * minute]) {
    const { answer } = await believe(Buffer.from(good), sign(good, noon + away), judge());
    assert.equal(answer, 'believed', String(away));
  }
  for (const away of [-5 * minute - second, -5 * minute - 1, 5 * minute + 1, 5 * minute + second]) {
    const by = judge();
    const verdict = await believe(Buffer.from(good), sign(good, noon + away), by);
    assert.deepEqual(verdict, doubt('time'), String(away));
    assert.deepEqual(by.asked, []);
  }
  // A clock that says nothing believes nothing.
  assert.deepEqual(await believe(Buffer.from(good), sign(good), judge(Number.NaN)), doubt('time'));
});

test('mail: a header or a body of another form is not believed, and the store is not asked [SR-P5-13]', async () => {
  const header = sign(good);
  const headers = [
    undefined,
    '',
    'signature',
    `${header}\n`,
    ` ${header}`,
    `${header}, ${header}`,
    header.replace('at=', 'at=0'),
    header.replace(String(noon), '2027-01-15T12:00:00Z'),
    header.replace('event-', 'event.'),
    header.replace('signature=', 'signature=a b'),
    `${header}${'0'.repeat(1000)}`,
  ];
  for (const given of headers) {
    const by = judge();
    assert.deepEqual(await believe(Buffer.from(good), given, by), doubt('form'), given);
    assert.deepEqual(by.asked, []);
  }
  const bodies: (string | Buffer)[] = [
    '',
    '{',
    'null',
    '7',
    '[]',
    '{}',
    good.replace('delivered', 'accepted'),
    good.replace('delivered', 'toString'),
    good.replace('mail-', 'mail.'),
    '{"identifier":7,"state":"delivered"}',
    Buffer.from([0xff, 0xfe]),
  ];
  for (const body of bodies) {
    const by = judge();
    const verdict = await believe(Buffer.from(body), sign(body), by);
    assert.deepEqual(verdict, doubt('form'), String(body));
    assert.deepEqual(by.asked, [], String(body));
  }
});

test('mail: a body over 64 KB is refused by its size, before its signature is made', async () => {
  const filled = (bytes: number): Buffer => Buffer.from(good.padEnd(bytes));
  const largest = filled(65_536);
  assert.equal((await believe(largest, sign(largest), judge())).answer, 'believed');
  for (const bytes of [65_537, 1_048_576]) {
    const body = filled(bytes);
    // Were the signature judged, that would be the word.
    const verdict = await believe(body, sign(body, noon, otherKey), judge());
    assert.deepEqual(verdict, doubt('form'), String(bytes));
  }
});

test('mail: a signing key of less than 32 bytes is refused', async () => {
  const short = createSecretKey(randomBytes(31));
  await assert.rejects(
    believe(Buffer.from(good), sign(good, noon, short), { ...judge(), signingKey: short }),
    TypeError,
  );
});
