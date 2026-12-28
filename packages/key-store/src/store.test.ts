import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createSecretKey, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { HashKeys } from '@rcm/keyed-hash';
import { protectText, revealText, type DataKeys, type Place } from '@rcm/protected-field';
import { startServer } from '@rcm/test-db';
import { KeyDatabaseError, keyStore, type KeyDatabase, type KeyStore, type Root } from './index.ts';
import {
  benchOf,
  between,
  hexOf,
  holdsNone,
  rootsOf,
  wiped,
  type Bench,
} from './test-support/bench.ts';
import { a1, a2, as, b1, firmA, firmB, nowhere, token } from './test-support/keys.ts';

const server = startServer();
const benches: Bench[] = [];
after(async () => {
  for (const bench of benches) await bench.end();
  server.stop();
});

const newBench = async (root?: ReturnType<typeof rootsOf>): Promise<Bench> => {
  const bench = await benchOf(server, root);
  benches.push(bench);
  return bench;
};
/** The platform, two firms, and their practices, made by the store. */
async function filled(root?: ReturnType<typeof rootsOf>): Promise<Bench> {
  const bench = await newBench(root);
  const { store } = bench;
  assert.deepEqual(
    [
      await store.createPlatform(),
      await store.createFirm(firmA),
      await store.createFirm(firmB),
      await store.createPractice(firmA, a1),
      await store.createPractice(firmA, a2),
      await store.createPractice(firmB, b1),
    ],
    Array(6).fill({ ok: true }),
  );
  return bench;
}
let shared: Bench;
before(async () => {
  shared = await filled();
});

/** The answer of a call that did nothing. A key that is not found is one that is not there. */
const no = (reason: string): { ok: false; reason: string; cause?: string; why?: string } => ({
  ok: false,
  reason,
  ...(reason === 'not_found' ? { cause: 'absent' } : {}),
  ...(reason === 'unavailable' ? { why: 'unknown' } : {}),
});
/** The answer for a key that is there and does not open. */
const shut = { ok: false, reason: 'not_found', cause: 'unopenable' };
const hex = (key: Uint8Array): string => Buffer.from(key).toString('hex');

interface Named {
  firm?: string;
  practice?: string;
  objectToken: string;
}
type Reference = Named & { reference: string };
/** A new key for an object, which has to be made. */
async function made(store: KeyStore, named: Named): Promise<{ named: Reference; key: string }> {
  const answer = await store.newObjectKey(named);
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal(answer.key.length, 32);
  assert.deepEqual(Object.keys(answer).sort(), ['key', 'ok', 'reference']);
  return { named: { ...named, reference: answer.reference }, key: hex(answer.key) };
}
/** The key in hexadecimal, or the reason why there is none. */
async function opened(store: KeyStore, named: Reference): Promise<string> {
  const answer = await store.openObjectKey(named);
  return answer.ok ? hex(answer.key) : answer.reason;
}

const rowsOf = (bench: Bench): string[] =>
  bench
    .sql(
      `SELECT concat_ws(' ', kind, coalesce(practice, firm), version, 'by', wrapped_by_version, state)
         FROM keys.wrapping_key
       UNION ALL
       SELECT concat_ws(' ', kind, firm, version, 'by', wrapped_by_version, state)
         FROM keys.leaf_key ORDER BY 1`,
    )
    .split('\n');

test('key store: a key is held under the level that may hold it [NFR-KEY-02]', async () => {
  const bench = await filled(rootsOf(1, 2));
  const { store } = bench;
  // The newest root wraps the platform and the firms, and nothing below them.
  assert.deepEqual(rowsOf(bench), [
    `data ${firmA} 1 by 1 in_use`,
    `data ${firmB} 1 by 1 in_use`,
    `firm ${firmA} 1 by 2 in_use`,
    `firm ${firmB} 1 by 2 in_use`,
    `hash ${firmA} 1 by 1 in_use`,
    `hash ${firmB} 1 by 1 in_use`,
    'platform 1 by 2 in_use',
    'platform_hash 1 by 1 in_use',
    `practice ${a1} 1 by 1 in_use`,
    `practice ${a2} 1 by 1 in_use`,
    `practice ${b1} 1 by 1 in_use`,
  ]);
  const ofPractice = await made(store, { firm: firmA, practice: a1, objectToken: token('01') });
  const ofFirm = await made(store, { firm: firmA, objectToken: token('02') });
  const ofOperator = await made(store, { objectToken: token('03') });
  assert.equal(
    bench.sql(
      `SELECT wrapped_by || ' ' || wrapping_key_version FROM keys.object_key ORDER BY object_token`,
    ),
    'practice 1\nfirm 1\nplatform 1',
  );

  // Opened by a second hand with the names written out there, each is the key that it is.
  const every = await bench.open();
  assert.equal(every.length, 14);
  assert.equal(new Set(every.map(({ key }) => hex(key))).size, 14, 'no two keys are the same');
  for (const { named, key } of [ofPractice, ofFirm, ofOperator]) {
    assert.equal(hex(await bench.keyOf(`object ${named.reference}`)), key);
    assert.equal(await opened(store, named), key);
  }

  // A new key goes under the newest key of its level.
  await bench.add({ kind: 'firm', firm: firmA }, 2, { level: 'root', version: 1 });
  await bench.add({ kind: 'practice', firm: firmA, practice: a1 }, 2, {
    level: 'firm',
    version: 2,
  });
  await store.createPractice(firmA, nowhere);
  assert.ok(rowsOf(bench).includes(`practice ${nowhere} 1 by 2 in_use`));
  const later = await made(store, { firm: firmA, practice: a1, objectToken: token('04') });
  assert.equal(
    bench.sql(
      `SELECT wrapping_key_version FROM keys.object_key WHERE object_token = '${token('04')}'`,
    ),
    '2',
  );
  assert.equal(hex(await bench.keyOf(`object ${later.named.reference}`)), later.key);
  // And what was made before opens with the key it was made under.
  for (const { named, key } of [ofPractice, ofFirm, ofOperator, later]) {
    assert.equal(await opened(store, named), key);
  }
});

test('key store: what is there is not made again, and nothing is made for an unknown firm [SR-P4-045]', async () => {
  const bench = await newBench();
  const { store } = bench;
  assert.deepEqual(await store.createPractice(firmA, a1), no('not_found'));
  assert.deepEqual(await store.newObjectKey({ objectToken: token('01') }), no('not_found'));
  assert.deepEqual(await store.leafKeys(firmA), no('not_found'));
  assert.deepEqual(await store.platformHashKeys(), no('not_found'));
  assert.deepEqual(rowsOf(bench), ['']);

  assert.deepEqual(await store.createPlatform(), { ok: true });
  assert.deepEqual(await store.createFirm(firmA), { ok: true });
  assert.deepEqual(await store.createFirm(firmB), { ok: true });
  assert.deepEqual(await store.createPractice(firmA, a1), { ok: true });
  const all = (): string => bench.sql('SELECT w FROM keys.wrapping_key w ORDER BY made_at');
  const before = all();
  assert.deepEqual(await store.createPlatform(), no('exists'));
  assert.deepEqual(await store.createFirm(firmA), no('exists'));
  // Written in capitals it is the same firm.
  assert.deepEqual(await store.createFirm(firmA.toUpperCase()), no('exists'));
  assert.deepEqual(await store.createPractice(firmA, a1), no('exists'));
  // A practice is of one firm.
  assert.deepEqual(await store.createPractice(firmB, a1), no('not_found'));
  assert.deepEqual(await store.createPractice(nowhere, a1), no('not_found'));
  assert.equal(all(), before);

  // One key for one object: a second call is given none.
  const named = { firm: firmA, practice: a1, objectToken: token('01') };
  const { named: first, key } = await made(store, named);
  assert.deepEqual(await store.newObjectKey(named), {
    ...no('exists'),
    reference: first.reference,
  });
  assert.equal(await opened(store, first), key);
  assert.equal(bench.sql('SELECT count(*) FROM keys.object_key'), '1');
  assert.deepEqual(
    await store.newObjectKey({ firm: firmA, practice: nowhere, objectToken: token('02') }),
    no('not_found'),
  );
  assert.deepEqual(
    await store.newObjectKey({ firm: nowhere, objectToken: token('02') }),
    no('not_found'),
  );
});

test('key store: a key opens only for the firm, practice and object it was made for [SR-P4-046]', async () => {
  const { store } = shared;
  const ofPractice = await made(store, { firm: firmA, practice: a1, objectToken: token('11') });
  const ofFirm = await made(store, { firm: firmA, objectToken: token('12') });
  const ofOperator = await made(store, { objectToken: token('13') });
  const { reference } = ofPractice.named;
  const objectToken = token('11');

  // The names are the same in capitals.
  assert.equal(
    await opened(store, {
      reference: reference.toUpperCase(),
      firm: firmA.toUpperCase(),
      practice: a1.toUpperCase(),
      objectToken: objectToken.toUpperCase(),
    }),
    ofPractice.key,
  );
  const wrong: Reference[] = [
    { reference, firm: firmA, practice: a2, objectToken },
    { reference, firm: firmB, practice: a1, objectToken },
    { reference, firm: firmB, practice: b1, objectToken },
    { reference, firm: a1, practice: firmA, objectToken },
    { reference, firm: firmA, objectToken },
    { reference, objectToken },
    { reference, firm: firmA, practice: a1, objectToken: token('12') },
    { reference: nowhere, firm: firmA, practice: a1, objectToken },
    { reference: ofFirm.named.reference, firm: firmA, practice: a1, objectToken },
    { ...ofFirm.named, practice: a1 },
    { ...ofFirm.named, firm: firmB },
    { reference: ofFirm.named.reference, objectToken: token('12') },
    // An operator's object is of no firm.
    { ...ofOperator.named, firm: firmA },
    { ...ofOperator.named, firm: firmA, practice: a1 },
  ];
  for (const named of wrong) {
    assert.deepEqual(await store.openObjectKey(named), no('not_found'));
    assert.deepEqual(await store.destroyObjectKey(named), no('not_found'));
  }
  // And none of that did anything to one.
  for (const { named, key } of [ofPractice, ofFirm, ofOperator]) {
    assert.equal(await opened(store, named), key);
  }
});

test('key store: a key is wrapped again once, from its firm to a practice, and never back [SR-P4-045]', async () => {
  const bench = shared;
  const { store } = bench;
  const { named, key } = await made(store, { firm: firmA, objectToken: token('21') });
  const { objectToken, reference } = named;
  const move = (firm: string, practice: string, more: Partial<Reference> = {}) =>
    store.moveObjectKeyToPractice({ reference, objectToken, ...more, firm, practice });

  for (const answer of [
    await move(firmB, a1),
    await move(firmB, b1),
    // A practice of another firm, and one that is nowhere.
    await move(firmA, b1),
    await move(firmA, nowhere),
    await move(firmA, a1, { objectToken: token('22') }),
    await move(firmA, a1, { reference: nowhere }),
  ]) {
    assert.deepEqual(answer, no('not_found'));
  }
  assert.equal(await opened(store, named), key);

  assert.deepEqual(await move(firmA, a1), { ok: true });
  // The same key, which opens with the practice named and without it no more.
  assert.equal(await opened(store, { ...named, practice: a1 }), key);
  assert.equal(await opened(store, named), 'not_found');
  assert.equal(await opened(store, { ...named, practice: a2 }), 'not_found');
  assert.equal(hex(await bench.keyOf(`object ${reference}`)), key);
  assert.equal(
    bench.sql(
      `SELECT concat_ws(' ', wrapped_by, practice, wrapping_key_version)
         FROM keys.object_key WHERE key_reference = '${reference}'`,
    ),
    `practice ${a1} 1`,
  );
  for (const practice of [a1, a2]) assert.deepEqual(await move(firmA, practice), no('not_allowed'));
  assert.equal(await opened(store, { ...named, practice: a1 }), key);

  // Destroyed between the reading of its row and the writing of it.
  const { named: lost } = await made(store, { firm: firmA, objectToken: token('27') });
  const late = bench.over({
    database: between(bench.database, {
      before: (text) => {
        if (!text.startsWith('UPDATE')) return;
        bench.sql(`UPDATE keys.object_key SET wrapped_key = NULL, state = 'destroyed'
                    WHERE key_reference = '${lost.reference}' AND state = 'in_use'`);
      },
    }),
  });
  assert.deepEqual(
    await late.moveObjectKeyToPractice({ ...lost, firm: firmA, practice: a1 }),
    no('not_found'),
  );

  // One that was made for a practice does not move, nor one of an operator.
  const born = await made(store, { firm: firmA, practice: a1, objectToken: token('23') });
  assert.deepEqual(await move(firmA, a2, born.named), no('not_allowed'));
  const operators = await made(store, { objectToken: token('24') });
  assert.deepEqual(await move(firmA, a1, operators.named), no('not_found'));

  // It comes under the newest key of the practice, from whichever key of the firm held it.
  const { named: old, key: kept } = await made(store, { firm: firmB, objectToken: token('25') });
  await bench.add({ kind: 'firm', firm: firmB }, 2, { level: 'root', version: 1 });
  await bench.add({ kind: 'practice', firm: firmB, practice: b1 }, 7, {
    level: 'firm',
    version: 2,
  });
  assert.deepEqual(await move(firmB, b1, old), { ok: true });
  assert.equal(await opened(store, { ...old, practice: b1 }), kept);
  assert.equal(
    bench.sql(
      `SELECT wrapping_key_version FROM keys.object_key WHERE key_reference = '${old.reference}'`,
    ),
    '7',
  );

  // Of two moves at once one is made.
  const { named: raced } = await made(store, { firm: firmA, objectToken: token('26') });
  const answers = await Promise.all(
    [a1, a2, a1, a2].map((practice) => move(firmA, practice, raced)),
  );
  assert.deepEqual(answers.map((answer) => (answer.ok ? 'ok' : answer.reason)).sort(), [
    'not_allowed',
    'not_allowed',
    'not_allowed',
    'ok',
  ]);
});

test('key store: a destroyed key is gone from the row, and nothing brings it back [NFR-KEY-10]', async () => {
  const bench = shared;
  const { store } = bench;
  for (const [tail, whose] of [
    ['31', { firm: firmA, practice: a1 }],
    ['32', { firm: firmA }],
    ['33', {}],
  ] as const) {
    const { named } = await made(store, { ...whose, objectToken: token(tail) });
    const old = bench.sql(
      `SELECT wrapped_key FROM keys.object_key WHERE key_reference = '${named.reference}'`,
    );
    assert.equal(old.length, 2 + 2 * 81);
    assert.deepEqual(await store.destroyObjectKey(named), { ok: true });
    const row = `SELECT concat_ws(' ', state, coalesce(wrapped_key::text, 'no key'), destroyed_at)
                   FROM keys.object_key WHERE key_reference = '${named.reference}'`;
    const gone = bench.sql(row);
    assert.match(gone, /^destroyed no key 2/);

    assert.equal(await opened(store, named), 'not_found');
    assert.deepEqual(
      await store.moveObjectKeyToPractice({ ...named, firm: firmA, practice: a1 }),
      no('not_found'),
    );
    assert.deepEqual(await store.destroyObjectKey(named), no('destroyed'));
    assert.deepEqual(await store.destroyObjectKey({ ...named, firm: firmB }), no('not_found'));
    // The object had its key: it is given no second one.
    assert.deepEqual(await store.newObjectKey({ ...whose, objectToken: token(tail) }), {
      ...no('exists'),
      reference: named.reference,
    });
    // Whoever kept the old bytes and has the login of the service cannot write them back.
    await as(bench.service, async ({ said }) => {
      const back = `UPDATE keys.object_key SET wrapped_key = $1, state = 'in_use'`;
      const kept = Buffer.from(old.slice(2), 'hex');
      const where = `WHERE key_reference = '${named.reference}'`;
      assert.equal(await said(`${back} ${where}`, [kept]), '23514 key_is_destroyed');
      assert.equal(
        await said(`${back}, wrapping_key_version = 9 ${where}`, [kept]),
        '23514 key_is_destroyed',
      );
    });
    assert.equal(bench.sql(row), gone);
    assert.equal(await opened(store, named), 'not_found');
  }

  // Destroyed and opened at once: the key or nothing, and never an error.
  for (let round = 0; round < 25; round += 1) {
    const { named, key } = await made(store, {
      firm: firmA,
      practice: a1,
      objectToken: token('00').replace('0193a000', `0193b0${String(round).padStart(2, '0')}`),
    });
    const [one, destroyed, two, again] = await Promise.all([
      opened(store, named),
      store.destroyObjectKey(named),
      opened(store, named),
      store.destroyObjectKey(named),
    ]);
    for (const answer of [one, two]) assert.ok(answer === key || answer === 'not_found', answer);
    assert.deepEqual(
      [destroyed, again].map((answer) => (answer.ok ? 'ok' : answer.reason)).sort(),
      ['destroyed', 'ok'],
    );
    assert.equal(await opened(store, named), 'not_found');
  }
});

test("key store: a firm's data and hash keys are given by version [SR-P4-047]", async () => {
  const bench = await filled();
  const { store } = bench;
  const first = await store.leafKeys(firmA);
  assert.ok(first.ok);
  assert.deepEqual([first.data.newest, first.hash.newest], [1, 1]);
  const exported = (keys: Root['keys'], version: number): string | undefined =>
    keys(version)?.export().toString('hex');
  assert.equal(exported(first.data.keys, 1), hex(await bench.keyOf(`data ${firmA} 1`)));
  assert.equal(exported(first.hash.keys, 1), hex(await bench.keyOf(`hash ${firmA} 1`)));
  assert.equal(first.data.keys(2), undefined);

  // They are the keys that the packages of fields and of hashes ask for.
  const asData: DataKeys = first.data.keys;
  const asHash: HashKeys = first.hash.keys;
  assert.equal(typeof asHash, 'function');
  const place: Place = { firm: firmA, table: 'an.invented', column: 'note', row: nowhere };
  const stored = protectText(asData, first.data.newest, place, 'an invented text');

  // A second firm key, a second data key under each of the two, and no new hash key.
  await bench.add({ kind: 'firm', firm: firmA }, 2, { level: 'root', version: 1 });
  const second = await bench.add({ kind: 'data', firm: firmA }, 2, { level: 'firm', version: 1 });
  const third = await bench.add({ kind: 'data', firm: firmA }, 3, { level: 'firm', version: 2 });
  const later = await store.leafKeys(firmA);
  assert.ok(later.ok);
  assert.deepEqual([later.data.newest, later.hash.newest], [3, 1]);
  assert.equal(exported(later.data.keys, 1), exported(first.data.keys, 1));
  assert.equal(exported(later.data.keys, 2), hex(second));
  assert.equal(exported(later.data.keys, 3), hex(third));
  for (const version of [0, 4, 255]) assert.equal(later.data.keys(version), undefined);
  assert.equal(exported(later.hash.keys, 1), exported(first.hash.keys, 1));
  assert.equal(later.hash.keys(2), undefined);
  assert.equal(revealText(later.data.keys, place, stored), 'an invented text');

  // The other firm has others, and a version that is destroyed is given no more.
  const other = await store.leafKeys(firmB);
  assert.ok(other.ok);
  assert.notEqual(exported(other.data.keys, 1), exported(first.data.keys, 1));
  await as(bench.service, ({ query }) =>
    query(
      `UPDATE keys.leaf_key SET wrapped = NULL, state = 'destroyed'
        WHERE firm = $1 AND kind = 'data' AND version = 3`,
      [firmA],
    ),
  );
  const fewer = await store.leafKeys(firmA);
  assert.ok(fewer.ok);
  assert.equal(fewer.data.newest, 2);
  assert.equal(fewer.data.keys(3), undefined);

  // The platform has a hash key alone.
  const second2 = await bench.add({ kind: 'platform_hash' }, 2, { level: 'platform', version: 1 });
  const platform = await store.platformHashKeys();
  assert.ok(platform.ok);
  assert.deepEqual(Object.keys(platform).sort(), ['hash', 'ok']);
  assert.equal(platform.hash.newest, 2);
  assert.equal(exported(platform.hash.keys, 1), hex(await bench.keyOf('platform_hash - 1')));
  assert.equal(exported(platform.hash.keys, 2), hex(second2));

  // With one of its two kinds gone a firm is given neither.
  await as(bench.service, ({ query }) =>
    query(
      `UPDATE keys.leaf_key SET wrapped = NULL, state = 'destroyed' WHERE firm = $1 AND kind = 'hash'`,
      [firmA],
    ),
  );
  assert.deepEqual(await store.leafKeys(firmA), no('not_found'));
});

test('key store: a key above that is gone, moved or changed opens nothing below it [NFR-KEY-02]', async () => {
  const bench = await filled();
  const { store } = bench;
  const ofFirm = await made(store, { firm: firmA, objectToken: token('01') });
  const ofPractice = await made(store, { firm: firmA, practice: a1, objectToken: token('02') });
  const elsewhere = await made(store, { firm: firmA, practice: a2, objectToken: token('03') });
  const others = await made(store, { firm: firmB, practice: b1, objectToken: token('04') });
  /** Writes bytes past the triggers, as a superuser can. */
  const write = (text: string): string =>
    bench.sql(`SET session_replication_role = 'replica'; ${text}`);
  const bytesOf = (table: string, where: string): string =>
    bench.sql(`SELECT quote_literal(${table === 'object_key' ? 'wrapped_key' : 'wrapped'})
                 FROM keys.${table} WHERE ${where}`);

  // The object key of another practice, of another firm, and one changed bit.
  const mine = `key_reference = '${ofPractice.named.reference}'`;
  const kept = bytesOf('object_key', mine);
  for (const bytes of [
    bytesOf('object_key', `key_reference = '${elsewhere.named.reference}'`),
    bytesOf('object_key', `key_reference = '${others.named.reference}'`),
    bytesOf('leaf_key', `firm = '${firmA}' AND kind = 'data'`),
  ]) {
    write(`UPDATE keys.object_key SET wrapped_key = ${bytes} WHERE ${mine}`);
    assert.equal(await opened(store, ofPractice.named), 'not_found');
  }
  for (const bit of [40, 300, 647]) {
    write(`UPDATE keys.object_key SET wrapped_key = set_bit(${kept}::bytea, ${String(bit)},
             1 - get_bit(${kept}::bytea, ${String(bit)})) WHERE ${mine}`);
    assert.equal(await opened(store, ofPractice.named), 'not_found');
  }
  write(`UPDATE keys.object_key SET wrapped_key = ${kept} WHERE ${mine}`);
  assert.equal(await opened(store, ofPractice.named), ofPractice.key);

  // A practice's key in the row of its neighbour, and a data key in that of the hash key.
  const [one, two] = [a1, a2].map((practice) => `practice = '${practice}'`);
  const own = bytesOf('wrapping_key', one ?? '');
  write(
    `UPDATE keys.wrapping_key SET wrapped = ${bytesOf('wrapping_key', two ?? '')} WHERE ${one ?? ''}`,
  );
  assert.equal(await opened(store, ofPractice.named), 'not_found');
  assert.equal(await opened(store, elsewhere.named), elsewhere.key);
  write(`UPDATE keys.wrapping_key SET wrapped = ${own} WHERE ${one ?? ''}`);
  const [data, hash] = ['data', 'hash'].map((kind) => `firm = '${firmA}' AND kind = '${kind}'`);
  write(
    `UPDATE keys.leaf_key SET wrapped = ${bytesOf('leaf_key', data ?? '')} WHERE ${hash ?? ''}`,
  );
  assert.deepEqual(await store.leafKeys(firmA), shut);
  assert.ok((await store.leafKeys(firmB)).ok);

  // A newer key of a firm that is destroyed holds nothing new: the one before it does.
  await bench.add({ kind: 'firm', firm: firmB }, 2, { level: 'root', version: 1 });
  await as(bench.service, ({ query }) =>
    query(
      `UPDATE keys.wrapping_key SET wrapped = NULL, state = 'destroyed'
        WHERE kind = 'firm' AND firm = $1 AND version = 2`,
      [firmB],
    ),
  );
  assert.deepEqual(await store.createPractice(firmB, nowhere), { ok: true });
  assert.ok(rowsOf(bench).includes(`practice ${nowhere} 1 by 1 in_use`));

  // A practice whose key was destroyed is given no second one.
  await as(bench.service, ({ query }) =>
    query(`UPDATE keys.wrapping_key SET wrapped = NULL, state = 'destroyed' WHERE practice = $1`, [
      nowhere,
    ]),
  );
  assert.deepEqual(await store.createPractice(firmB, nowhere), no('exists'));

  // The key of the firm destroyed: everything of the firm is shut, and nothing of another.
  await as(bench.service, ({ query }) =>
    query(
      `UPDATE keys.wrapping_key SET wrapped = NULL, state = 'destroyed'
        WHERE kind = 'firm' AND firm = $1`,
      [firmA],
    ),
  );
  for (const { named } of [ofFirm, ofPractice, elsewhere]) {
    assert.equal(await opened(store, named), 'not_found');
  }
  assert.deepEqual(await store.leafKeys(firmA), shut);
  assert.deepEqual(await store.createPractice(firmA, token('fe')), no('not_found'));
  assert.deepEqual(
    await store.newObjectKey({ firm: firmA, objectToken: token('09') }),
    no('not_found'),
  );
  assert.deepEqual(
    await store.moveObjectKeyToPractice({ ...ofFirm.named, firm: firmA, practice: a1 }),
    shut,
  );
  assert.deepEqual(await store.createFirm(firmA), no('exists'), 'it is made no second time');
  assert.equal(await opened(store, others.named), others.key);
});

test('key store: without the version of the root that is asked for nothing is opened or written [ADR-021]', async () => {
  const bench = await filled();
  const { named } = await made(bench.store, {
    firm: firmA,
    practice: a1,
    objectToken: token('01'),
  });
  const count = (): string =>
    bench.sql(`SELECT (SELECT count(*) FROM keys.wrapping_key) + (SELECT count(*) FROM keys.leaf_key)
                      + (SELECT count(*) FROM keys.object_key)`);
  const before = count();
  const later = rootsOf(2);
  const lacking: Root[] = [
    { keys: later.keys, newest: 2 },
    {
      keys: () => {
        throw new Error('a root that cannot be had');
      },
      newest: 1,
    },
  ];
  for (const root of lacking) {
    const store = bench.over({ root });
    for (const answer of [
      await store.openObjectKey(named),
      await store.newObjectKey({ firm: firmA, objectToken: token('02') }),
      await store.newObjectKey({ objectToken: token('02') }),
      await store.createPractice(firmA, nowhere),
      await store.leafKeys(firmA),
      await store.platformHashKeys(),
    ]) {
      assert.deepEqual(answer, no('no_root'));
    }
  }
  // One that gives no key of 32 bytes is a mistake of ours, and is said to be one.
  const short = createSecretKey(randomBytes(16));
  const mistaken = bench.over({ root: { keys: () => short, newest: 1 } });
  await assert.rejects(mistaken.openObjectKey(named), {
    name: 'TypeError',
    message: 'wrapping key: not a key of 32 bytes',
  });
  // The newest version is one that the provider does not have.
  const empty = bench.over({ root: { keys: bench.root.keys, newest: 2 } });
  assert.deepEqual(await empty.createFirm(nowhere), no('no_root'));
  assert.equal(count(), before);
  const bare = await newBench();
  const without = bare.over({ root: { keys: () => undefined, newest: 1 } });
  assert.deepEqual(await without.createPlatform(), no('no_root'));
  assert.deepEqual(rowsOf(bare), ['']);
});

test('key store: a firm is made whole or not at all, and once [SR-P4-045]', async () => {
  const bench = await newBench();
  const cut = (at: number): KeyStore =>
    bench.over({
      database: between(bench.database, {
        after: (number) => {
          if (number !== at) return;
          server.sql(
            bench.name,
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE usename = 'rcm_key_service' AND datname = current_database()`,
          );
        },
      }),
    });
  // After each of its statements, and so before its commit as well.
  let statements = 0;
  await bench
    .over({ database: between(bench.database, { after: (number) => (statements = number) }) })
    .createFirm(firmB);
  assert.ok(statements >= 3);
  for (let at = 1; at <= statements; at += 1) {
    assert.deepEqual(await cut(at).createFirm(firmA), no('unavailable'), String(at));
    assert.equal(rowsOf(bench).filter((row) => row.includes(firmA)).length, 0, String(at));
  }

  // Many at once make one.
  const { store } = bench;
  const outcomes = async (calls: Promise<{ ok: boolean; reason?: string }>[]): Promise<string[]> =>
    (await Promise.all(calls)).map(({ ok, reason }) => (ok ? 'ok' : (reason ?? ''))).sort();
  const once = [...Array<string>(7).fill('exists'), 'ok'];
  const eight = Array.from({ length: 8 });
  assert.deepEqual(await outcomes(eight.map(() => store.createPlatform())), once);
  assert.deepEqual(await outcomes(eight.map(() => store.createFirm(firmA))), once);
  assert.equal(rowsOf(bench).filter((row) => row.includes(firmA)).length, 3);
  assert.deepEqual(await outcomes(eight.map(() => store.createPractice(firmA, a1))), once);
  const named = { firm: firmA, practice: a1, objectToken: token('01') };
  assert.deepEqual(await outcomes(eight.map(() => store.newObjectKey(named))), once);
  assert.equal(bench.sql('SELECT count(*) FROM keys.object_key'), '1');
  // Two firms that claim one practice at once: it is of one of them.
  assert.deepEqual(await outcomes([firmA, firmB].map((firm) => store.createPractice(firm, a2))), [
    'not_found',
    'ok',
  ]);

  // A clash that a second look does not explain is no reason to go on for ever.
  let tries = 0;
  const clashing = bench.over({
    database: {
      transaction: () => {
        tries += 1;
        return Promise.reject(new KeyDatabaseError('23505', 'wrapping_key_version'));
      },
      end: () => Promise.resolve(),
    },
  });
  assert.deepEqual(await clashing.createFirm(nowhere), no('unavailable'));
  assert.equal(tries, 2);

  await bench.database.end();
  assert.deepEqual(await store.createFirm(nowhere), no('unavailable'));
  assert.deepEqual(await store.leafKeys(firmA), no('unavailable'));
});

test('key store: a key whose making was not answered is found again by its object [SR-P4-045]', async () => {
  const { store } = shared;
  // It is kept, and the connection is lost before that is said.
  const unanswered = shared.over({ database: unansweredOf(shared) });
  for (const [tail, whose] of [
    ['51', { firm: firmA, practice: a1 }],
    ['52', { firm: firmA }],
    ['53', {}],
  ] as const) {
    const named = { ...whose, objectToken: token(tail) };
    assert.deepEqual(await unanswered.newObjectKey(named), no('unavailable'));
    const again = await store.newObjectKey(named);
    assert.deepEqual(Object.keys(again).sort(), ['ok', 'reason', 'reference']);
    assert.ok(!again.ok && again.reason === 'exists');
    const reference = again.reference ?? assert.fail('it has no reference');
    assert.equal(
      await opened(store, { ...named, reference }),
      hex(await shared.keyOf(`object ${reference}`)),
    );
    assert.deepEqual(await store.destroyObjectKey({ ...named, reference }), { ok: true });
  }
});

test('key store: a thousand keys made at once are a thousand keys [SR-P4-024]', async () => {
  const { store } = shared;
  const names = Array.from({ length: 1000 }, (_, index) => ({
    firm: firmA,
    ...(index % 2 === 0 ? { practice: a1 } : {}),
    objectToken: token('00').replace('0193a000', `0193c${String(index).padStart(3, '0')}`),
  }));
  const all = await Promise.all(names.map((named) => made(store, named)));
  assert.equal(new Set(all.map(({ key }) => key)).size, 1000);
  assert.equal(new Set(all.map(({ named }) => named.reference)).size, 1000);
  const again = await Promise.all(all.map(({ named }) => opened(store, named)));
  assert.deepEqual(
    again,
    all.map(({ key }) => key),
  );
});

test('key store: what is not a name is refused before the database is asked [SR-P4-046]', async () => {
  const { store } = shared;
  const unasked = neverAsked(shared);
  const objectToken = token('41');
  const calls: [string, () => Promise<unknown>][] = [
    ['firm: not a uuid', () => unasked.createFirm('')],
    ['firm: not a uuid', () => unasked.createFirm(`${firmA} `)],
    ['firm: not a uuid', () => unasked.createFirm(undefined as unknown as string)],
    ['firm: not a uuid', () => unasked.leafKeys(firmA.replaceAll('-', ''))],
    ['firm: not a uuid', () => unasked.createPractice('x', a1)],
    ['practice: not a uuid', () => unasked.createPractice(firmA, [a1] as unknown as string)],
    ['objectToken: not a uuid', () => unasked.newObjectKey({} as Named)],
    ['practice: named without its firm', () => unasked.newObjectKey({ practice: a1, objectToken })],
    ['reference: not a uuid', () => unasked.openObjectKey({ objectToken } as Reference)],
    [
      // Named with nothing in it is not left out: the caller meant to name one.
      'firm: not a uuid',
      () => unasked.newObjectKey({ firm: undefined, objectToken } as unknown as Named),
    ],
    [
      'practice: not a uuid',
      () =>
        unasked.openObjectKey({
          reference: nowhere,
          firm: firmA,
          practice: null,
          objectToken,
        } as unknown as Reference),
    ],
    [
      'the call: something that is no part of one',
      () => unasked.newObjectKey({ firm: firmA, objectToken, reference: nowhere } as Named),
    ],
    [
      'the call: something that is no part of one',
      () => unasked.newObjectKey({ practise: a1, firm: firmA, objectToken } as Named),
    ],
    [
      // What it inherits would be passed over.
      'the call: not a plain object',
      () => {
        const inheriting = Object.create({ practice: a1 }) as Named;
        return unasked.newObjectKey(Object.assign(inheriting, { objectToken }));
      },
    ],
    ['the call: not a plain object', () => unasked.newObjectKey(null as unknown as Named)],
    // It could answer something else each time it is asked.
    ['the call: not a plain object', () => unasked.newObjectKey(new Proxy({ objectToken }, {}))],
    ['the call: not a plain object', () => unasked.newObjectKey(firmA as unknown as Named)],
    [
      'firm: not a uuid',
      () =>
        unasked.moveObjectKeyToPractice({ reference: nowhere, practice: a1, objectToken } as never),
    ],
    [
      'practice: not a uuid',
      () =>
        unasked.moveObjectKeyToPractice({ reference: nowhere, firm: firmA, objectToken } as never),
    ],
  ];
  for (const [message, call] of calls) {
    await assert.rejects(call, { name: 'TypeError', message });
  }
  // Read once: a field that answers something else the second time is not asked again.
  let asked = 0;
  const changing = {
    get objectToken() {
      asked += 1;
      return objectToken;
    },
  };
  await assert.rejects(store.newObjectKey(changing), {
    message: 'the call: something that is no part of one',
  });
  assert.equal(asked, 0);
});

/** A database that does everything and never says that it did. */
const unansweredOf = (bench: Bench): KeyDatabase => ({
  transaction: async (work) => {
    await bench.database.transaction(work);
    throw new KeyDatabaseError();
  },
  end: () => Promise.resolve(),
});

/** A store whose database is never to be asked. */
function neverAsked(bench: Bench): KeyStore {
  const refuse = (): never => assert.fail('the database was asked');
  return bench.over({ database: { transaction: refuse, end: refuse } });
}

test('key store: the bytes that held a key are nought when a function returns [ADR-021]', async () => {
  const bench = await filled();
  const { store } = bench;
  const [root, firm, practice] = ['root', `firm ${firmA} 1`, `practice ${a1} 1`];
  /** Contents by the names of the keys they are, each as often as it was overwritten. */
  const named = async (contents: Buffer[]): Promise<string[]> => {
    const names = new Map((await bench.open()).map(({ what, key }) => [hex(key), what]));
    for (const key of bench.root.bytes.values()) names.set(hex(key), root);
    // What is no key of the store is the key of one wrapped key alone, made of the key above it.
    return contents.map((key) => names.get(hex(key)) ?? 'sub-key').sort();
  };
  const after = async (work: () => Promise<{ ok: boolean }>): Promise<string[]> =>
    named(
      await wiped(async () => {
        assert.ok((await work()).ok);
      }),
    );
  // The store overwrites each key that it held. The package that wraps overwrites its own copy
  // of the key above and the sub-key, each time, and of the key that it wraps, not of one that
  // it opens for the store. The root is a key object: its bytes are read out of it, and copied.
  const rootRead = [root, root, 'sub-key'];
  const by = (key: string): string[] => [key, 'sub-key'];
  const list = (...parts: (string | string[])[]): string[] => parts.flat().sort();
  const firmOpened = [...rootRead, firm];
  const practiceOpened = [...firmOpened, ...by(firm), practice];

  const [f, d, h] = ['firm', 'data', 'hash'].map((kind) => `${kind} ${nowhere} 1`) as [
    string,
    string,
    string,
  ];
  assert.deepEqual(
    await after(() => store.createFirm(nowhere)),
    list([...rootRead, f, f], [...by(f), d, d], [...by(f), h, h]),
  );
  const p = `practice ${nowhere} 1`;
  assert.deepEqual(
    await after(() => store.createPractice(firmA, nowhere)),
    list(firmOpened, by(firm), [p, p]),
  );

  // The key that is given out is the caller's, and is not touched.
  let given: { about: Reference; key: Uint8Array } | undefined;
  const newObject = await after(async () => {
    const answer = await store.newObjectKey({
      firm: firmA,
      practice: a1,
      objectToken: token('01'),
    });
    assert.ok(answer.ok);
    const { reference, key } = answer;
    given = { about: { firm: firmA, practice: a1, objectToken: token('01'), reference }, key };
    return answer;
  });
  const { about, key: givenKey } = given ?? assert.fail();
  const object = `object ${about.reference}`;
  // Its one copy is the one that was wrapped.
  assert.deepEqual(newObject, list(practiceOpened, by(practice), object));
  assert.equal(hex(givenKey), hex(await bench.keyOf(object)));
  assert.deepEqual(
    await after(async () => {
      const answer = await store.openObjectKey(about);
      assert.ok(answer.ok);
      assert.equal(hex(answer.key), hex(givenKey));
      return answer;
    }),
    list(practiceOpened, by(practice)),
  );
  assert.deepEqual(
    await after(() => store.leafKeys(firmA)),
    list(firmOpened, [...by(firm), `data ${firmA} 1`], [...by(firm), `hash ${firmA} 1`]),
  );
  assert.deepEqual(
    await after(() => store.platformHashKeys()),
    list([...rootRead, 'platform - 1'], [...by('platform - 1'), 'platform_hash - 1']),
  );
  const { named: moving } = await made(store, { firm: firmA, objectToken: token('02') });
  // Opened once for the way out of the firm, and once for the way into the practice.
  assert.deepEqual(
    await after(() => store.moveObjectKeyToPractice({ ...moving, firm: firmA, practice: a1 })),
    list(
      [firmOpened, practiceOpened].flat(),
      [...by(firm), `object ${moving.reference}`],
      by(practice),
    ),
  );
  const bare = await newBench();
  const newPlatform = await wiped(() => bare.store.createPlatform());
  const [bareRoot = assert.fail()] = bare.root.bytes.values();
  const [own, ownHash] = [await bare.keyOf('platform - 1'), await bare.keyOf('platform_hash - 1')];
  const known = [bareRoot, bareRoot, own, own, own, ownHash, ownHash];
  const isKnown = (key: Buffer): boolean => known.some((one) => one.equals(key));
  assert.deepEqual(hexOf(newPlatform.filter(isKnown)), hexOf(known));
  assert.equal(newPlatform.length, known.length + 2);

  // Nor is one left behind by a call that fails.
  const refusing = bench.over({
    database: between(bench.database, {
      before: (text) => {
        if (text.startsWith('INSERT')) throw new Error('refused by the test');
      },
    }),
  });
  const left = await wiped(() =>
    assert.rejects(
      refusing.newObjectKey({ firm: firmA, practice: a1, objectToken: token('03') }),
      /refused by the test/,
    ),
  );
  const repeated = hexOf(left).filter((key, at, all) => all.indexOf(key) !== all.lastIndexOf(key));
  assert.deepEqual(await named(left), list(practiceOpened, by(practice), ['sub-key', 'sub-key']));
  // The one it had made is in no row, and has no name here. It was overwritten twice, as were
  // the root and the two above it, and no true sub-key was.
  assert.equal(new Set(repeated).size, 4);

  // A key that was opened and whose transaction was not ended is not given out either.
  const unanswered = bench.over({ database: unansweredOf(bench) });
  assert.deepEqual(
    await named(
      await wiped(async () => {
        assert.deepEqual(await unanswered.openObjectKey(about), no('unavailable'));
      }),
    ),
    list(practiceOpened, by(practice), object),
  );
});

test('key store: no function gives out a wrapping key or lists keys [NFR-KEY-04]', async () => {
  const names = [
    'createFirm',
    'createPlatform',
    'createPractice',
    'destroyObjectKey',
    'leafKeys',
    'moveObjectKeyToPractice',
    'newObjectKey',
    'openObjectKey',
    'platformHashKeys',
  ];
  const { database, root } = shared;
  const plain = keyStore({ database, root: { keys: root.keys, newest: root.newest } });
  assert.deepEqual(Object.keys(plain).sort(), names);
  assert.ok(Object.isFrozen(plain));

  // Of all that was ever given out in this file nothing is a key that wraps another.
  let given = 0;
  for (const bench of benches) {
    const wrapping = (await bench.open()).filter(({ what }) =>
      /^(?:platform|firm|practice) /.test(what),
    );
    const forbidden = new Set(
      hexOf([...wrapping.map(({ key }) => key), ...bench.root.bytes.values()]),
    );
    given += bench.given.length;
    for (const key of bench.given) assert.ok(!forbidden.has(hex(key)));
    // Nor is the wrapped form of any in an answer.
    const stored = bench.sql(
      `SELECT encode(wrapped, 'hex') FROM keys.wrapping_key WHERE wrapped IS NOT NULL
       UNION ALL SELECT encode(wrapped, 'hex') FROM keys.leaf_key WHERE wrapped IS NOT NULL`,
    );
    const text = bench.said.join('\n');
    for (const wrapped of stored.split('\n').filter((line) => line !== '')) {
      holdsNone(text, [Buffer.from(wrapped, 'hex')], 'an answer');
    }
  }
  assert.ok(given > 2000);
});

test('key store: no root is in the database, in a line or in an error [ADR-021]', async () => {
  const { status, stdout, stderr } = spawnSync(
    process.env.CONTAINER_CLI ?? 'docker',
    ['logs', server.container],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(status, 0);
  const lines = stdout + stderr;
  assert.match(lines, /ERROR/, 'the server wrote of what it refused');
  for (const bench of benches) {
    const keys = [
      ...bench.root.bytes.values(),
      ...(await bench.open()).map(({ key }) => key),
      ...bench.given,
    ];
    const rows = bench.sql(
      `SELECT * FROM keys.wrapping_key; SELECT * FROM keys.leaf_key; SELECT * FROM keys.object_key`,
    );
    holdsNone(rows, keys, 'a row');
    holdsNone(bench.said.join('\n'), keys, 'an answer or an error');
    holdsNone(lines, keys, 'a line of the server');
  }
});
