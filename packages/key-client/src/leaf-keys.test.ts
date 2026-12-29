import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { LeafKeys, Refusal, Versions } from './answer.ts';
import { heldKeys, type HeldKeys } from './leaf-keys.ts';

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const firmOf = (number: number): string =>
  `0193a000-0000-7000-8000-${String(number).padStart(12, '0')}`;
const [firm, other] = [firmOf(1), firmOf(2)];
const no = (reason: Refusal['reason']): Refusal => ({ ok: false, reason });
const silence = no('unavailable');

const versions = (newest: number): Versions => ({
  newest,
  keys: new Map(
    Array.from({ length: newest }, (_, at) => [at + 1, createSecretKey(randomBytes(32))]),
  ),
});
const keysOf = (newest = 1): LeafKeys & { ok: true } => ({
  ok: true,
  data: versions(newest),
  hash: versions(1),
});

interface Bench {
  held: HeldKeys;
  clock: { now: number };
  /** Every fetch, in its order. */
  fetched: string[];
  /** What the next fetches are answered. */
  says: { answer: LeafKeys | Promise<LeafKeys> };
}
function bench(): Bench {
  const clock = { now: 5 * hour };
  const fetched: string[] = [];
  const says: Bench['says'] = { answer: keysOf() };
  const held = heldKeys(
    (asked) => {
      fetched.push(asked);
      return Promise.resolve(says.answer);
    },
    () => clock.now,
  );
  return { held, clock, fetched, says };
}

test('key client: 50 who ask at once for the keys of one firm make one fetch [ADR-021]', async (t) => {
  const { held, fetched, says } = bench();
  t.after(held.drop);
  const later = Promise.withResolvers<LeafKeys>();
  says.answer = later.promise;
  const asked = Array.from({ length: 50 }, () => held.ask(firm));
  const elsewhere = held.ask(other);
  await turn();
  assert.deepEqual(fetched, [firm, other]);
  const keys = keysOf();
  later.resolve(keys);
  for (const answer of await Promise.all(asked)) assert.equal(answer, keys);
  await elsewhere;
  // Held now, they are given without another.
  assert.equal(await held.ask(firm), keys);
  assert.equal(fetched.length, 2);
});

test('key client: at 5 minutes one fetch in the background, and nobody waits for it [ADR-021]', async (t) => {
  const { held, clock, fetched, says } = bench();
  t.after(held.drop);
  const first = await held.ask(firm);
  clock.now += 5 * minute - 1;
  await held.ask(firm);
  assert.equal(fetched.length, 1);
  clock.now += 1;
  const later = Promise.withResolvers<LeafKeys>();
  says.answer = later.promise;
  for (let count = 0; count < 5; count += 1) assert.equal(await held.ask(firm), first);
  assert.equal(fetched.length, 2);
  const second = keysOf(2);
  later.resolve(second);
  await turn();
  assert.equal(await held.ask(firm), second);
  // Its 5 minutes begin with it.
  clock.now += 5 * minute - 1;
  await held.ask(firm);
  assert.equal(fetched.length, 2);
});

test('key client: silence leaves the keys until 2 hours after the last good fetch [ADR-021]', async (t) => {
  const { held, clock, fetched, says } = bench();
  t.after(held.drop);
  const keys = await held.ask(firm);
  says.answer = silence;
  // A firm that nobody asked for in the outage before has nothing.
  assert.equal(await held.ask(other), silence);
  for (const elapsed of [10, 100, 119]) {
    clock.now = 5 * hour + elapsed * minute;
    assert.equal(await held.ask(firm), keys, String(elapsed));
    await turn();
  }
  clock.now = 7 * hour;
  assert.equal(await held.ask(firm), keys);
  await turn();
  clock.now = 7 * hour + second;
  assert.equal(await held.ask(firm), silence);
  // Nothing negative is held: the service is back.
  const count = fetched.length;
  const back = keysOf();
  says.answer = back;
  assert.equal(await held.ask(firm), back);
  assert.equal(fetched.length, count + 1);
});

test('key client: a refusal empties what is held at once, and is the answer [ADR-021]', async (t) => {
  for (const reason of ['not_allowed', 'destroyed', 'not_found'] as const) {
    const { held, clock, fetched, says } = bench();
    t.after(held.drop);
    const keys = await held.ask(firm);
    clock.now += 5 * minute;
    says.answer = no(reason);
    assert.equal(await held.ask(firm), keys);
    await turn();
    // Not from a memory of the refusal either: each asks again.
    for (let count = 3; count < 5; count += 1) {
      assert.deepEqual(await held.ask(firm), no(reason));
      assert.equal(fetched.length, count);
    }
    // And silence brings nothing back.
    says.answer = silence;
    assert.equal(await held.ask(firm), silence);
  }
});

test('key client: a version that is not held is looked for once in 10 seconds [ADR-021]', async (t) => {
  const { held, clock, fetched, says } = bench();
  t.after(held.drop);
  const wanted = { kind: 'data', version: 2 } as const;
  const first = await held.ask(firm);
  // Not there yet: one fetch, and what came of it.
  assert.equal(await held.ask(firm, wanted), first);
  assert.equal(fetched.length, 2);
  says.answer = keysOf(2);
  clock.now += 10 * second - 1;
  assert.equal(await held.ask(firm, wanted), first);
  held.look(firm);
  assert.equal(fetched.length, 2);
  clock.now += 1;
  assert.equal(await held.ask(firm, wanted), says.answer);
  assert.equal(fetched.length, 3);
  assert.equal(await held.ask(firm, wanted), says.answer);
  assert.equal(fetched.length, 3);
  // The hash has no such version, and the 10 seconds are those of the firm.
  await held.ask(firm, { kind: 'hash', version: 2 });
  assert.equal(fetched.length, 3);
  // Without waiting, for the next who asks.
  clock.now += 10 * second;
  const third = keysOf(3);
  says.answer = third;
  held.look(firm);
  assert.equal(fetched.length, 4);
  await turn();
  assert.equal(await held.ask(firm), third);
  // Of a firm that is not held there is nothing to look for.
  held.look(other);
  assert.equal(fetched.length, 4);
});

test('key client: whoever waits for a version gets the refusal of the refresh, and keeps its keys through silence [ADR-021]', async (t) => {
  for (const reason of ['not_allowed', 'unavailable'] as const) {
    const { held, clock, fetched, says } = bench();
    t.after(held.drop);
    const keys = await held.ask(firm);
    clock.now += 5 * minute;
    const later = Promise.withResolvers<LeafKeys>();
    says.answer = later.promise;
    // It starts the refresh and does not wait for it.
    assert.equal(await held.ask(firm), keys);
    const waiting = [2, 3].map((version) => held.ask(firm, { kind: 'data', version }));
    later.resolve(no(reason));
    const expected = reason === 'unavailable' ? keys : no(reason);
    assert.deepEqual(await Promise.all(waiting), [expected, expected]);
    assert.equal(fetched.length, 2);
  }
});

test('key client: of 10,001 firms 10,000 are held, and the one asked longest ago went [ADR-021]', async (t) => {
  const { held, fetched } = bench();
  t.after(held.drop);
  for (let number = 1; number <= 10_000; number += 1) await held.ask(firmOf(number));
  // Asked again, the first is no longer the one of longest ago.
  await held.ask(firmOf(1));
  assert.equal(fetched.length, 10_000);
  await held.ask(firmOf(10_001));
  await held.ask(firmOf(1));
  await held.ask(firmOf(3));
  await held.ask(firmOf(10_001));
  assert.equal(fetched.length, 10_001);
  await held.ask(firmOf(2));
  assert.equal(fetched.length, 10_002);
});

test('key client: a firm that nobody asks for leaves the memory after 2 hours, and at the end all do [ADR-021, NFR-KEY-09]', async (t) => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { held, clock, says } = bench();
  /** Whether the runtime still has the key of this firm. Nothing else refers to it. */
  const kept = async (number: number): Promise<WeakRef<KeyObject>> => {
    const answer = keysOf();
    says.answer = answer;
    await held.ask(firmOf(number));
    says.answer = silence;
    return new WeakRef(answer.data.keys.get(1) ?? assert.fail());
  };
  const isThere = async (one: WeakRef<KeyObject>): Promise<boolean> => {
    // What a weak reference gave lives until the end of the turn.
    await turn();
    collect();
    return one.deref() !== undefined;
  };
  const first = await kept(1);
  clock.now += hour;
  const later = await kept(2);
  clock.now += hour;
  t.mock.timers.tick(minute);
  assert.equal(await isThere(first), true);
  clock.now += second;
  t.mock.timers.tick(minute);
  assert.equal(await isThere(first), false);
  assert.equal(await isThere(later), true);
  held.drop();
  assert.equal(await isThere(later), false);
});

test('key client: an answer that comes after the end is not held [ADR-021]', async () => {
  const { held, fetched, says } = bench();
  const later = Promise.withResolvers<LeafKeys>();
  says.answer = later.promise;
  const asked = held.ask(firm);
  held.drop();
  later.resolve(keysOf());
  assert.deepEqual(await asked, silence);
  assert.deepEqual(await held.ask(firm), silence);
  assert.equal(fetched.length, 1);
});
