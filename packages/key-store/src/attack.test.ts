import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { KeyStore } from './index.ts';
import { benchOf, counted, hexOf, rootsOf, type Bench } from './test-support/bench.ts';
import { a1, a2, as, b1, firmA, firmB, nowhere, token } from './test-support/keys.ts';

const server = startServer();
const benches: Bench[] = [];
after(async () => {
  for (const bench of benches) await bench.end();
  server.stop();
});
const root = rootsOf(1);
async function filled(): Promise<Bench> {
  const bench = await benchOf(server, root);
  benches.push(bench);
  const { store } = bench;
  for (const answer of [
    await store.createPlatform(),
    await store.createFirm(firmA),
    await store.createFirm(firmB),
    await store.createPractice(firmA, a1),
    await store.createPractice(firmA, a2),
    await store.createPractice(firmB, b1),
  ]) {
    assert.deepEqual(answer, { ok: true });
  }
  return bench;
}
let bench: Bench;
before(async () => {
  bench = await filled();
});

const notFound = { ok: false, reason: 'not_found', cause: 'absent' };
const shut = { ...notFound, cause: 'unopenable' };

/** The reference of a new key, which has to be made. */
async function madeFor(objectToken: string, firm?: string, practice?: string): Promise<string> {
  const answer = await bench.store.newObjectKey({
    ...(firm === undefined ? {} : { firm }),
    ...(practice === undefined ? {} : { practice }),
    objectToken,
  });
  assert.ok(answer.ok);
  return answer.reference;
}

test('key store: the caller of another firm finds nothing, and learns nothing from how it is asked [SR-P4-046]', async () => {
  const [ofPractice, ofFirm, ofOperator, gone, mine] = [
    { reference: await madeFor(token('01'), firmA, a1), objectToken: token('01') },
    { reference: await madeFor(token('02'), firmA), objectToken: token('02') },
    { reference: await madeFor(token('03')), objectToken: token('03') },
    { reference: await madeFor(token('04'), firmA, a1), objectToken: token('04') },
    { reference: await madeFor(token('05'), firmB), objectToken: token('05') },
  ];
  await bench.store.destroyObjectKey({ ...gone, firm: firmA, practice: a1 });
  const unknown = { reference: nowhere, objectToken: token('09') };

  /** The same call for what is not there at all, and for what is another's. */
  const same = async (
    what: string,
    call: (store: KeyStore, about: { reference: string; objectToken: string }) => Promise<unknown>,
    others: { reference: string; objectToken: string }[],
  ): Promise<void> => {
    const nothing = await counted(bench, (store) => call(store, unknown));
    assert.deepEqual(nothing.answer, notFound, what);
    assert.ok(nothing.statements > 0, what);
    for (const about of others) {
      assert.deepEqual(await counted(bench, (store) => call(store, about)), nothing, what);
    }
  };
  const theirs = [ofPractice, ofFirm, ofOperator, gone];
  for (const whose of [
    { firm: firmB },
    { firm: firmB, practice: b1 },
    { firm: firmB, practice: a1 },
  ]) {
    const what = JSON.stringify(whose);
    await same(what, (store, about) => store.openObjectKey({ ...about, ...whose }), theirs);
    await same(what, (store, about) => store.destroyObjectKey({ ...about, ...whose }), theirs);
  }
  // Its own firm's caller with the wrong practice, none, or the wrong object.
  await same(
    'another practice',
    (store, about) => store.openObjectKey({ ...about, firm: firmA, practice: a2 }),
    [...theirs, { ...ofPractice, objectToken: token('02') }],
  );
  await same(
    'another object',
    (store, about) => store.openObjectKey({ ...about, firm: firmA, practice: a1 }),
    [ofFirm, ofOperator, gone, { ...ofPractice, objectToken: token('02') }],
  );
  await same('no firm', (store, about) => store.openObjectKey(about), [ofPractice, ofFirm, gone]);
  for (const practice of [b1, a1]) {
    await same(
      `a move to ${practice}`,
      (store, about) => store.moveObjectKeyToPractice({ ...about, firm: firmB, practice }),
      theirs,
    );
  }

  await same(
    'a move of another object',
    (store, about) => store.moveObjectKeyToPractice({ ...about, firm: firmA, practice: a2 }),
    [
      ofOperator,
      gone,
      { ...ofFirm, objectToken: token('01') },
      { ...ofPractice, reference: nowhere },
    ],
  );

  // Its own object and firm with a practice of another, beside one that is nowhere.
  const moved = (practice: string) =>
    counted(bench, (store) => store.moveObjectKeyToPractice({ ...mine, firm: firmB, practice }));
  assert.deepEqual((await moved(nowhere)).answer, notFound);
  assert.deepEqual(await moved(a1), await moved(nowhere));
  const wrapped = (practice: string) =>
    counted(bench, (store) =>
      store.newObjectKey({ firm: firmB, practice, objectToken: token('08') }),
    );
  assert.deepEqual((await wrapped(nowhere)).answer, notFound);
  assert.deepEqual(await wrapped(a1), await wrapped(nowhere));

  // The token of another's object is not said to have a key: an owner is told, and nobody
  // learns from the number of statements that there was something to tell.
  const taken = (whose: { firm: string; practice?: string }, objectToken: string) =>
    counted(bench, (store) => store.newObjectKey({ ...whose, objectToken }));
  const toOwner = await taken({ firm: firmA, practice: a1 }, ofPractice.objectToken);
  assert.deepEqual(toOwner.answer, {
    ok: false,
    reason: 'exists',
    reference: ofPractice.reference,
  });
  for (const whose of [
    { firm: firmB },
    { firm: firmB, practice: b1 },
    { firm: firmB, practice: a1 },
    { firm: firmA },
    { firm: firmA, practice: a2 },
  ]) {
    assert.deepEqual(await taken(whose, ofPractice.objectToken), {
      answer: notFound,
      statements: toOwner.statements,
    });
  }
  for (const { objectToken } of theirs) {
    for (const practice of [undefined, b1]) {
      assert.deepEqual(
        await bench.store.newObjectKey({
          firm: firmB,
          ...(practice === undefined ? {} : { practice }),
          objectToken,
        }),
        notFound,
      );
    }
    assert.deepEqual(
      await bench.store.newObjectKey({ firm: firmA, practice: a2, objectToken }),
      notFound,
    );
  }

  // Nor is a practice of another firm: the answer is that for a firm that is nowhere.
  const practiceFor = (firm: string, practice = a1) =>
    counted(bench, (store) => store.createPractice(firm, practice));
  assert.deepEqual((await practiceFor(nowhere)).answer, notFound);
  assert.deepEqual(await practiceFor(firmB), await practiceFor(nowhere));
  assert.deepEqual(await practiceFor(firmB), await practiceFor(nowhere, nowhere));
  assert.deepEqual(await bench.store.leafKeys(nowhere), notFound);
  // And all of it left the keys of the first firm where they were.
  for (const [about, practice] of [
    [ofPractice, a1],
    [ofFirm, undefined],
  ] as const) {
    const answer = await bench.store.openObjectKey({
      ...about,
      firm: firmA,
      ...(practice === undefined ? {} : { practice }),
    });
    assert.ok(answer.ok);
  }
});

test('key store: a firm cannot claim the practice of another with a later version of its key [SR-P4-046]', async () => {
  const claim = await filled();
  const { store } = claim;
  const insert = `INSERT INTO keys.wrapping_key
    (kind, firm, practice, version, wrapped, wrapped_by_version)
    VALUES ('practice', $1, $2, $3, $4, 1)`;
  await as(claim.service, async ({ said }) => {
    for (const practice of [a1, nowhere]) {
      assert.equal(
        await said(insert, [firmB, practice, 2, randomBytes(81)]),
        '23514 key_of_one_firm',
      );
    }
  });
  const objectToken = token('41');
  assert.deepEqual(await store.newObjectKey({ firm: firmB, practice: a1, objectToken }), notFound);
  assert.deepEqual(await store.createPractice(firmB, a1), notFound);
  assert.deepEqual(await store.createPractice(firmA, a1), { ok: false, reason: 'exists' });
  // The firm whose practice it is has the later version, and works on under it.
  await claim.add({ kind: 'practice', firm: firmA, practice: a1 }, 2, {
    level: 'firm',
    version: 1,
  });
  const named = { firm: firmA, practice: a1, objectToken };
  const answer = await store.newObjectKey(named);
  assert.ok(answer.ok);
  assert.ok((await store.openObjectKey({ ...named, reference: answer.reference })).ok);
  assert.deepEqual(await store.createPractice(firmB, nowhere), { ok: true });
});

test('key store: bytes of a key that were kept from before open nothing in another row [ADR-021]', async () => {
  const about = { firm: firmA, practice: a1, objectToken: token('21') };
  const reference = await madeFor(token('21'), firmA, a1);
  await as(bench.service, async ({ query, said }) => {
    const { rows } = await query(
      'SELECT wrapped_key FROM keys.object_key WHERE key_reference = $1',
      [reference],
    );
    const kept = rows[0]?.wrapped_key;
    assert.deepEqual(await bench.store.destroyObjectKey({ ...about, reference }), { ok: true });
    // The login of the service puts them into a new row, for the same object no more.
    const insert = `INSERT INTO keys.object_key
      (key_reference, object_token, firm, practice, wrapped_key, wrapped_by, wrapping_key_version)
      VALUES ($1, $2, $3, $4, $5, 'practice', 1)`;
    assert.equal(
      await said(insert, [nowhere, token('21'), firmA, a1, kept]),
      '23505 object_key_object',
    );
    assert.equal(
      await said(insert, [reference, token('22'), firmA, a1, kept]),
      '23505 object_key_pkey',
    );
    assert.equal(await said(insert, [nowhere, token('22'), firmA, a1, kept]), 'taken 1');
    assert.equal(await said(insert, [token('23'), token('23'), firmB, b1, kept]), 'taken 1');
  });
  for (const named of [
    { ...about, objectToken: token('22'), reference: nowhere },
    { firm: firmB, practice: b1, objectToken: token('23'), reference: token('23') },
  ]) {
    assert.deepEqual(await bench.store.openObjectKey(named), shut);
  }
  assert.deepEqual(await bench.store.openObjectKey({ ...about, reference }), notFound);
});

test('key store: a stolen database has no key in it, and a stolen root opens nothing alone [ADR-021]', async () => {
  // No 32 bytes of what the tables hold are a key: every place in every wrapped form.
  const keys = new Set(
    hexOf((await bench.open()).map(({ key }) => key).concat(...root.bytes.values())),
  );
  assert.ok(keys.size > 12);
  const stored = bench
    .sql(
      `SELECT encode(wrapped, 'hex') FROM keys.wrapping_key WHERE wrapped IS NOT NULL
       UNION ALL SELECT encode(wrapped, 'hex') FROM keys.leaf_key WHERE wrapped IS NOT NULL
       UNION ALL SELECT encode(wrapped_key, 'hex') FROM keys.object_key WHERE wrapped_key IS NOT NULL`,
    )
    .split('\n');
  assert.ok(stored.length > 12);
  for (const wrapped of stored) {
    assert.equal(wrapped.length, 162);
    for (let at = 0; at <= 162 - 64; at += 1) assert.ok(!keys.has(wrapped.slice(at, at + 64)));
  }
  // With another root nothing of it opens.
  const thief = bench.over({ root: rootsOf(1) });
  const about = { firm: firmA, objectToken: token('31') };
  const reference = await madeFor(token('31'), firmA);
  for (const answer of [
    await thief.openObjectKey({ ...about, reference }),
    await thief.leafKeys(firmA),
    await thief.platformHashKeys(),
  ]) {
    assert.deepEqual(answer, shut);
  }

  // The same root over another database gives other keys: none is made from the root.
  const other = await filled();
  const [here, there] = [await bench.open(), await other.open()];
  const ofHere = new Map(here.map(({ what, key }) => [what, key.toString('hex')]));
  assert.equal(there.length, 11);
  for (const { what, key } of there) {
    assert.ok(ofHere.has(what), what);
    assert.notEqual(ofHere.get(what), key.toString('hex'), what);
  }
  assert.deepEqual(await other.store.openObjectKey({ ...about, reference }), notFound);
});

test('key store: a key that does not open is told from one that is not there [SR-P4-045]', async () => {
  const bench = await filled();
  const { store } = bench;
  const inFirm = { firm: firmB, objectToken: token('71') };
  const inPractice = { firm: firmB, practice: b1, objectToken: token('72') };
  const [ofFirm, ofPractice] = [
    await store.newObjectKey(inFirm),
    await store.newObjectKey(inPractice),
  ];
  assert.ok(ofFirm.ok && ofPractice.ok);
  /** Changes one bit of a wrapped key, past the triggers as a superuser can. The same again undoes it. */
  const turn = (table: string, column: string, where: string): void => {
    bench.sql(`SET session_replication_role = 'replica';
      UPDATE keys.${table} SET ${column} = set_bit(${column}, 300, 1 - get_bit(${column}, 300))
       WHERE ${where}`);
  };
  const calls = {
    leafKeys: () => store.leafKeys(firmB),
    platformHashKeys: () => store.platformHashKeys(),
    openOfFirm: () => store.openObjectKey({ ...inFirm, reference: ofFirm.reference }),
    openOfPractice: () => store.openObjectKey({ ...inPractice, reference: ofPractice.reference }),
    move: () =>
      store.moveObjectKeyToPractice({ ...inFirm, practice: b1, reference: ofFirm.reference }),
    createPractice: () => store.createPractice(firmB, nowhere),
    newObjectKey: () => store.newObjectKey({ firm: firmB, objectToken: token('73') }),
  };
  /** The calls that answer that a key is there and does not open. */
  const shutNow = async (names = Object.keys(calls)): Promise<string[]> => {
    const found: string[] = [];
    for (const name of names) {
      const answer = await calls[name as keyof typeof calls]();
      if (answer.ok) continue;
      assert.deepEqual(answer, shut, name);
      found.push(name);
    }
    return found;
  };
  const oneFirm = `kind = 'firm' AND firm = '${firmB}'`;
  const steps = ['leafKeys', 'openOfFirm', 'openOfPractice', 'move'];
  for (const [table, column, where, expected] of [
    ['leaf_key', 'wrapped', `firm = '${firmB}' AND kind = 'hash'`, ['leafKeys']],
    ['leaf_key', 'wrapped', "kind = 'platform_hash'", ['platformHashKeys']],
    ['wrapping_key', 'wrapped', "kind = 'platform'", ['platformHashKeys']],
    ['wrapping_key', 'wrapped', oneFirm, [...steps, 'createPractice', 'newObjectKey']],
    ['wrapping_key', 'wrapped', `practice = '${b1}'`, ['openOfPractice', 'move']],
    ['object_key', 'wrapped_key', `key_reference = '${ofFirm.reference}'`, ['openOfFirm', 'move']],
    // Made under a version that is not there: the row is, and it does not open.
    ['leaf_key', 'wrapped_by_version', `firm = '${firmB}' AND kind = 'data'`, ['leafKeys']],
    ['wrapping_key', 'version', oneFirm, steps],
  ] as const) {
    const isVersion = column.endsWith('version');
    const to = (version: number): string =>
      bench.sql(`SET session_replication_role = 'replica';
        UPDATE keys.${table} SET ${column} = ${String(version)} WHERE ${where}`);
    if (isVersion) to(7);
    else turn(table, column, where);
    // What makes a new row is asked only where it is expected to make none.
    const asked = Object.keys(calls).filter(
      (name) =>
        !['move', 'createPractice', 'newObjectKey'].includes(name) ||
        (expected as readonly string[]).includes(name),
    );
    assert.deepEqual((await shutNow(asked)).sort(), [...expected].sort(), `${table} ${where}`);
    if (isVersion) to(1);
    else turn(table, column, where);
  }
  assert.deepEqual(await shutNow(), [], 'all is as it was');

  // Of a firm, and of the platform, nobody learns by the number of statements which it was.
  const leaves = (firm: string) => counted(bench, (one) => one.leafKeys(firm));
  const nothing = await leaves(nowhere);
  assert.deepEqual(nothing, { answer: notFound, statements: 2 });
  turn('leaf_key', 'wrapped', `firm = '${firmB}' AND kind = 'hash'`);
  assert.deepEqual(await leaves(firmB), { answer: shut, statements: 2 });
  turn('leaf_key', 'wrapped', "kind = 'platform_hash'");
  const platform = (of: Bench) => counted(of, (one) => one.platformHashKeys());
  assert.deepEqual(await platform(bench), { answer: shut, statements: 2 });
  const bare = await benchOf(server);
  benches.push(bare);
  assert.deepEqual(await platform(bare), { answer: notFound, statements: 2 });
});

test('key store: a leaf key whose row is lost is no key that was never made [SR-P4-047]', async () => {
  /** What is answered after rows were removed past the triggers, as a superuser can. */
  const after = async (...lost: string[]): Promise<unknown[]> => {
    const own = await filled();
    for (const where of lost) {
      own.sql(`SET session_replication_role = 'replica'; DELETE FROM keys.${where}`);
    }
    const [firm, platform] = [
      await counted(own, (store) => store.leafKeys(firmA)),
      await counted(own, (store) => store.platformHashKeys()),
    ];
    assert.deepEqual([firm.statements, platform.statements], [2, 2]);
    assert.ok((await own.store.leafKeys(firmB)).ok);
    return [firm.answer, platform.answer].map((answer) => (answer.ok ? 'ok' : answer));
  };
  const leaf = (kind: string): string => `leaf_key WHERE firm = '${firmA}' AND kind = '${kind}'`;
  const firmKey = `wrapping_key WHERE kind = 'firm' AND firm = '${firmA}'`;
  assert.deepEqual(await after(leaf('hash')), [shut, 'ok']);
  assert.deepEqual(await after(leaf('data')), [shut, 'ok']);
  assert.deepEqual(await after(leaf('data'), leaf('hash')), [shut, 'ok']);
  assert.deepEqual(await after("leaf_key WHERE kind = 'platform_hash'"), ['ok', shut]);
  // Nothing of it is left, as of a firm that was never made.
  assert.deepEqual(await after(leaf('data'), leaf('hash'), firmKey), [notFound, 'ok']);

  // One kind destroyed as it should be. With the row of the other lost it is no such firm,
  // whether the key of the firm is there or not.
  const own = await filled();
  const leaves = () => counted(own, (store) => store.leafKeys(firmA));
  await as(own.service, ({ query }) =>
    query("UPDATE keys.leaf_key SET wrapped = NULL, state = 'destroyed' WHERE firm = $1", [firmA]),
  );
  assert.deepEqual(await leaves(), { answer: notFound, statements: 2 });
  // All of the firm destroyed, and no row lost.
  const gone = await filled();
  await as(gone.service, async ({ query }) => {
    for (const table of ['leaf_key', 'wrapping_key']) {
      const destroy = `UPDATE keys.${table} SET wrapped = NULL, state = 'destroyed' WHERE firm = $1`;
      await query(destroy, [firmA]);
    }
  });
  assert.deepEqual(await counted(gone, (store) => store.leafKeys(firmA)), {
    answer: notFound,
    statements: 2,
  });
  own.sql(`SET session_replication_role = 'replica'; DELETE FROM keys.${leaf('hash')}`);
  assert.deepEqual(await leaves(), { answer: shut, statements: 2 });
  own.sql(`SET session_replication_role = 'replica'; DELETE FROM keys.${firmKey}`);
  assert.deepEqual(await leaves(), { answer: shut, statements: 2 });
});
