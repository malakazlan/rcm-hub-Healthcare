import assert from 'node:assert/strict';
import { createHmac, createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { KeyStore, LeafKeys } from '@rcm/key-store';
import type { HashKeys } from '@rcm/keyed-hash';
import { protectText, revealText, type DataKeys, type Place } from '@rcm/protected-field';
import { startServer } from '@rcm/test-db';
import { identities, type Grant, type Operation } from './identities.ts';
import { keyService, type Response } from './service.ts';
import {
  a1,
  a2,
  b1,
  benchOf,
  everything,
  firmA,
  firmB,
  formsOf,
  job,
  nowhere,
  person,
  serviceOver,
  uuid,
  type Bench,
} from './test-support/bench.ts';

const server = startServer();
const benches: Bench[] = [];
after(async () => {
  for (const bench of benches) await bench.end();
  server.stop();
});
const newBench = async (): Promise<Bench> => {
  const bench = await benchOf(server);
  benches.push(bench);
  return bench;
};
/** The platform, two firms and their practices. */
let bench: Bench;
before(async () => {
  bench = await newBench();
  assert.ok((await bench.store.createPlatform()).ok);
  const { service } = serviceOver(bench.store);
  for (const [firm, practice] of [
    [firmA, a1],
    [firmA, a2],
    [firmB, b1],
  ]) {
    await service.serve('api', { operation: 'firm.create', firm });
    const made = await service.serve('api', { operation: 'practice.create', firm, practice });
    assert.deepEqual(made, { ok: true });
  }
});

const no = (reason: string): object => ({ ok: false, reason });
const asked = { component: 'file_service', actor: { user: person }, reason: 'read' };
const ofFirm = (tail: string): Record<string, unknown> => ({
  firm: firmA,
  practice: null,
  objectToken: uuid(tail),
  ...asked,
});
const token = uuid('71');
const reference = uuid('72');
/** One good request of every operation. */
const requests: Record<Operation, object> = {
  'firm.create': { firm: firmA },
  'practice.create': { firm: firmA, practice: a1 },
  'leaf.fetch': { firm: firmA },
  'platform_hash.fetch': {},
  'object.new': { firm: firmA, practice: a1, objectToken: token, ...asked },
  'object.open': { firm: firmA, practice: a1, objectToken: token, reference, ...asked },
  'object.move': { firm: firmA, practice: a1, objectToken: token, reference, ...asked },
};
const operations = Object.keys(requests) as Operation[];

/** The reason of an answer that has only a reason, or `ok`. */
const said = (answer: Response): string => (answer.ok ? 'ok' : answer.reason);

/** A key whose bytes the test still holds after it was given out. */
interface Held {
  leaf: (kind: string, bytes?: Buffer) => LeafKeys;
  held: Map<string, Buffer>;
}
function holding(): Held {
  const held = new Map<string, Buffer>();
  return {
    held,
    leaf: (kind, bytes = randomBytes(32)) => ({
      newest: 1,
      keys: (version) =>
        version === 1
          ? Object.assign(createSecretKey(bytes), {
              export: () => {
                held.set(kind, bytes);
                return bytes;
              },
            })
          : undefined,
    }),
  };
}
const isNought = (bytes: Uint8Array | undefined): boolean =>
  bytes?.every((byte) => byte === 0) ?? assert.fail('there are no bytes');

/** A store that is asked only for what a test names. */
function storeOf(functions: Partial<KeyStore>): KeyStore {
  const unasked = (): never => assert.fail('the store was asked');
  return {
    createPlatform: unasked,
    createFirm: unasked,
    createPractice: unasked,
    newObjectKey: unasked,
    openObjectKey: unasked,
    moveObjectKeyToPractice: unasked,
    destroyObjectKey: unasked,
    leafKeys: unasked,
    platformHashKeys: unasked,
    ...functions,
  };
}

test('key service: each identity may do what its row says and nothing else [ADR-021, NFR-KEY-04]', async () => {
  // Written out by hand: an identity that is added without its row here fails.
  const allowed: Record<string, { operations: Operation[]; leaf: string[] }> = {
    api: {
      // The file service runs in the interface server. Nobody may move a key yet.
      operations: ['firm.create', 'practice.create', 'leaf.fetch', 'object.new', 'object.open'],
      leaf: ['data', 'hash'],
    },
  };
  assert.deepEqual(Object.keys(identities).sort(), Object.keys(allowed).sort());
  const { service, lines } = serviceOver(bench.store);
  for (const [identity, { operations: may, leaf }] of Object.entries(allowed)) {
    // A name that no line could hold would shut its owner out.
    assert.match(identity, /^[a-z][a-z_]{0,31}$/);
    for (const operation of operations) {
      const answer = await service.serve(identity, { operation, ...requests[operation] });
      assert.equal(said(answer) === 'not_allowed', !may.includes(operation), operation);
      if (operation !== 'leaf.fetch' || !may.includes(operation)) continue;
      assert.deepEqual(Object.keys(answer).sort(), [...leaf, 'ok'].sort());
    }
  }
  assert.deepEqual(
    lines()
      .filter((line) => line.answer === 'not_allowed')
      .map((line) => line.op),
    ['platform_hash.fetch', 'object.move'],
  );
});

test('key service: who is not in the table is refused whatever it asks, before the store is [ADR-021]', async () => {
  const { service, lines } = serviceOver(storeOf({}));
  const strangers = ['', 'Api', 'API', 'api ', 'api/1', 'api.', 'api\0', 'a'.repeat(1000)].concat([
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
  ]);
  for (const identity of strangers) {
    for (const operation of operations) {
      const request = { operation, ...requests[operation] };
      assert.deepEqual(await service.serve(identity, request), no('not_allowed'));
    }
    for (const request of [undefined, {}, { operation: 'other' }, { operation: 'leaf.fetch' }]) {
      assert.deepEqual(await service.serve(identity, request), no('not_allowed'));
    }
  }
  assert.equal(lines().length, strangers.length * (operations.length + 4));
  for (const line of lines()) {
    assert.deepEqual([line.code, 'identity' in line], ['keys.refused', false]);
  }
  // Known, and asking for what is not given to it: said before the form of it is judged.
  const wrong = { operation: 'object.move', firm: 'x' };
  assert.deepEqual(await service.serve('api', wrong), no('not_allowed'));
  for (const request of [undefined, [], { operation: 'leaf.fetch ' }, { operation: 'other' }]) {
    assert.deepEqual(await service.serve('api', request), no('bad_request'));
  }
  // A name that is no text is a mistake of the transport.
  for (const identity of [undefined, null, ['api'], { toString: () => 'api' }]) {
    await assert.rejects(service.serve(identity as string, {}), TypeError);
  }
});

test("key service: a firm's keys are fetched in every version, and are the keys of the store [SR-P4-047]", async () => {
  const { service, lines } = serviceOver(bench.store);
  const answer = await service.serve('api', { operation: 'leaf.fetch', firm: firmB });
  assert.ok(answer.ok && answer.data && answer.hash);
  assert.deepEqual(Object.keys(answer).sort(), ['data', 'hash', 'ok']);
  const store = await bench.store.leafKeys(firmB);
  assert.ok(store.ok);

  // A field that the store's own key protects opens with the one that was given, and back.
  const [first] = answer.data.keys;
  assert.ok(first);
  const given = createSecretKey(first.key);
  const data: DataKeys = (version) => (version === first.version ? given : undefined);
  const place: Place = { firm: firmB, table: 'an.invented', column: 'note', row: nowhere };
  const text = 'an invented text';
  assert.equal(revealText(data, place, protectText(store.data.keys, 1, place, text)), text);
  assert.equal(revealText(store.data.keys, place, protectText(data, 1, place, text)), text);
  // The product has no purpose of a hash yet, so the key is tried as what a hash is made of.
  const [one] = answer.hash.keys;
  const stored: HashKeys = store.hash.keys;
  const hashed = (key: KeyObject | Uint8Array | undefined): string =>
    createHmac('sha256', key ?? assert.fail())
      .update(text)
      .digest('hex');
  assert.equal(hashed(one?.key), hashed(stored(1)));
  assert.notEqual(hashed(one?.key), hashed(first.key));

  // What is given is the caller's own: overwritten there, it is whole at the next fetch.
  const kept = Buffer.from(first.key).toString('hex');
  first.key.fill(0);
  const again = await service.serve('api', { operation: 'leaf.fetch', firm: firmB });
  assert.ok(again.ok && again.data);
  assert.equal(Buffer.from(again.data.keys[0]?.key ?? []).toString('hex'), kept);
  assert.deepEqual(
    lines().map(({ count }) => count),
    [2, 2],
  );
});

test('key service: five versions of each key are all given, and one that is gone is left out [SR-P4-047]', async () => {
  const keys = new Map(
    ['data', 'hash'].flatMap((kind) =>
      [1, 2, 4, 5, 6].map((version) => [`${kind} ${String(version)}`, randomBytes(32)] as const),
    ),
  );
  const leaf = (kind: string): LeafKeys => ({
    newest: 6,
    keys: (version) => {
      const key = keys.get(`${kind} ${String(version)}`);
      return key && createSecretKey(key);
    },
  });
  const store = storeOf({
    leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: leaf('hash') }),
  });
  const { service, lines } = serviceOver(store);
  const versions = (kind: string): object => ({
    newest: 6,
    keys: [1, 2, 4, 5, 6].map((version) => ({
      version,
      key: keys.get(`${kind} ${String(version)}`),
    })),
  });
  assert.deepEqual(await service.serve('api', { operation: 'leaf.fetch', firm: firmA }), {
    ok: true,
    data: versions('data'),
    hash: versions('hash'),
  });
  assert.equal(lines()[0]?.count, 10);
});

test('key service: a kind that is not granted is not given, and its bytes are never read [ADR-021, NFR-KEY-04]', async () => {
  const table = (leaf: Grant['leaf']): Record<string, Grant> => ({
    one: { operations: ['leaf.fetch'], leaf },
  });
  const fetch = { operation: 'leaf.fetch', firm: firmA };
  for (const [kind, other] of [
    ['data', 'hash'],
    ['hash', 'data'],
  ] as const) {
    const { held, leaf } = holding();
    const store = storeOf({
      leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: leaf('hash') }),
    });
    const answer = await serviceOver(store, { identities: table([kind]) }).service.serve(
      'one',
      fetch,
    );
    assert.deepEqual(answer, {
      ok: true,
      [kind]: { newest: 1, keys: [{ version: 1, key: held.get(kind) }] },
    });
    assert.ok(!held.has(other));
    // And over the real store.
    const real = await serviceOver(bench.store, { identities: table([kind]) }).service.serve(
      'one',
      fetch,
    );
    assert.deepEqual(Object.keys(real).sort(), [kind, 'ok'].sort());
  }
  const none = serviceOver(storeOf({}), { identities: table([]) });
  assert.deepEqual(await none.service.serve('one', fetch), no('not_allowed'));
});

test('key service: the hash key of the platform is given to whom the table names [ADR-053]', async () => {
  const fetch = { operation: 'platform_hash.fetch' };
  const { service, lines } = serviceOver(bench.store, { identities: everything });
  const answer = await service.serve('tester', fetch);
  assert.ok(answer.ok && answer.hash);
  assert.deepEqual(Object.keys(answer).sort(), ['hash', 'ok']);
  const store = await bench.store.platformHashKeys();
  assert.ok(store.ok);
  assert.deepEqual(answer.hash, {
    newest: 1,
    keys: [{ version: 1, key: store.hash.keys(1)?.export() }],
  });
  assert.deepEqual([lines()[0]?.code, lines()[0]?.count], ['keys.fetch', 1]);
});

test('key service: a key of an object is made, opened and moved for whoever names it whole [SR-P4-046]', async () => {
  const { service } = serviceOver(bench.store, { identities: everything });
  const serve = (operation: Operation, fields: object): Promise<Response> =>
    service.serve('tester', { operation, ...fields });
  const named = ofFirm('01');
  const made = await serve('object.new', { ...named, reason: 'write' });
  assert.ok(made.ok && made.key && made.reference !== undefined);
  assert.deepEqual(Object.keys(made).sort(), ['key', 'ok', 'reference']);
  const mine = { ...named, reference: made.reference };
  const opened = await serve('object.open', mine);
  assert.deepEqual(opened, { ok: true, key: new Uint8Array(made.key) });
  // A second making gives the reference and never the key.
  assert.deepEqual(await serve('object.new', named), {
    ok: false,
    reason: 'exists',
    reference: made.reference,
  });

  const moved = { ...mine, practice: a1, reason: 'release' };
  // A practice of another firm, as one that is nowhere.
  for (const practice of [b1, nowhere]) {
    assert.deepEqual(await serve('object.move', { ...moved, practice }), no('not_found'));
  }
  assert.deepEqual(await serve('object.move', moved), { ok: true });
  assert.deepEqual(await serve('object.move', moved), no('not_allowed'));
  assert.deepEqual(await serve('object.open', { ...mine, practice: a1 }), opened);
  assert.deepEqual(await serve('object.open', mine), no('not_found'));
  assert.deepEqual(await serve('object.new', { ...named, practice: a1 }), {
    ok: false,
    reason: 'exists',
    reference: made.reference,
  });
});

test("key service: another firm's object is answered as one that is not there, in as many statements [SR-P4-046]", async () => {
  let statements = 0;
  const store = bench.over(() => (statements += 1));
  const { service, lines } = serviceOver(store, { identities: everything });
  const counted = async (operation: Operation, fields: object): Promise<unknown[]> => {
    statements = 0;
    const answer = await service.serve('tester', { operation, ...asked, ...fields });
    return [answer, statements];
  };
  const mine = { firm: firmA, practice: a1, objectToken: uuid('02') };
  const free = { firm: firmA, practice: null, objectToken: uuid('03') };
  const [ofPractice, ofTheFirm] = [
    await service.serve('tester', { operation: 'object.new', ...asked, ...mine }),
    await service.serve('tester', { operation: 'object.new', ...asked, ...free }),
  ];
  assert.ok(ofPractice.ok && ofTheFirm.ok);
  const [one, two] = [ofPractice.reference, ofTheFirm.reference];

  const nothing = await counted('object.open', {
    ...mine,
    objectToken: uuid('09'),
    reference: nowhere,
  });
  assert.deepEqual(nothing, [no('not_found'), 1]);
  for (const other of [
    { firm: firmB, practice: b1 },
    { firm: firmB, practice: a1 },
    { firm: firmB, practice: null },
    { firm: firmA, practice: a2 },
    { firm: firmA, practice: null },
  ]) {
    assert.deepEqual(await counted('object.open', { ...mine, reference: one, ...other }), nothing);
  }
  // The references of two objects exchanged open neither.
  assert.deepEqual(await counted('object.open', { ...mine, reference: two }), nothing);
  assert.deepEqual(await counted('object.open', { ...free, reference: one }), nothing);
  const moves = { ...free, firm: firmB, practice: b1 };
  assert.deepEqual(
    await counted('object.move', { ...moves, reference: two }),
    await counted('object.move', { ...moves, reference: nowhere }),
  );
  const makes = (firm: string, practice: string | null, objectToken: string) =>
    counted('object.new', { firm, practice, objectToken });
  assert.deepEqual(await makes(firmB, b1, uuid('02')), await makes(firmB, nowhere, uuid('02')));
  assert.deepEqual((await makes(firmB, b1, uuid('02')))[0], no('not_found'));
  // None of it is a key that does not open.
  assert.ok(lines().every((line) => line.code !== 'keys.unopenable'));
});

test('key service: every answer of the store becomes one word of the service, and nothing more [NFR-KEY-04]', async () => {
  const words = {
    exists: 'exists',
    not_allowed: 'not_allowed',
    destroyed: 'destroyed',
    no_root: 'unavailable',
    unavailable: 'unavailable',
  } as const;
  const refusals = [
    ...Object.entries(words).map(([reason, word]) => [{ ok: false, reason }, word] as const),
    [{ ok: false, reason: 'not_found', cause: 'absent' }, 'not_found'] as const,
    [{ ok: false, reason: 'not_found', cause: 'unopenable' }, 'not_found'] as const,
  ];
  for (const [refusal, word] of refusals) {
    // More than the store says today: none of it is passed on.
    const answers = (): Promise<never> =>
      Promise.resolve({ ...refusal, version: 7, message: 'of the database' } as never);
    const { service, lines } = serviceOver(
      storeOf({
        createFirm: answers,
        createPractice: answers,
        leafKeys: answers,
        platformHashKeys: answers,
        newObjectKey: answers,
        openObjectKey: answers,
        moveObjectKeyToPractice: answers,
      }),
      { identities: everything },
    );
    for (const operation of operations) {
      const answer = await service.serve('tester', { operation, ...requests[operation] });
      assert.deepEqual(answer, no(word), operation);
    }
    assert.deepEqual(
      lines().map((line) => line.answer),
      operations.map(() => word),
    );
  }
  const gone = { ok: false, reason: 'exists', reference } as const;
  const { service, lines } = serviceOver(storeOf({ newObjectKey: () => Promise.resolve(gone) }), {
    identities: everything,
  });
  const request = { operation: 'object.new', ...requests['object.new'] };
  assert.deepEqual(await service.serve('tester', request), gone);
  assert.equal(lines()[0]?.object, reference);
});

test('key service: one line is written for each call, with who asked, for what and why [NFR-KEY-05, SR-P4-046]', async () => {
  let clock = 1000;
  const now = (): number => (clock += 2.5);
  const { held, leaf } = holding();
  const key = randomBytes(32);
  const store = storeOf({
    createFirm: () => Promise.resolve({ ok: true }),
    createPractice: () => Promise.resolve({ ok: false, reason: 'exists' }),
    leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: leaf('hash') }),
    platformHashKeys: () => Promise.resolve({ ok: true, hash: leaf('hash') }),
    newObjectKey: () => Promise.resolve({ ok: true, reference, key: Buffer.from(key) }),
    openObjectKey: () => Promise.resolve({ ok: true, key: Buffer.from(key) }),
    moveObjectKeyToPractice: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
  });
  const { service, lines } = serviceOver(store, {
    identities: { ...everything, ...identities },
    now,
  });
  /** The line of a call, without what every line has. */
  const lineOf = async (
    operation: string,
    fields: object,
    identity = 'tester',
  ): Promise<object> => {
    const at = lines().length;
    await service.serve(identity, { operation, ...fields });
    assert.equal(lines().length, at + 1);
    const { time, service: name, build, ...rest } = lines()[at] ?? {};
    assert.match(String(time), /^2\d{3}-/);
    assert.deepEqual([name, build], ['keys', 'dev']);
    return rest;
  };
  const by = { identity: 'tester', ms: 2.5 };
  const ofObject = { firm: firmA, practice: a1, object: reference, component: 'file_service' };
  assert.deepEqual(await lineOf('firm.create', requests['firm.create']), {
    ...{ level: 'info', code: 'keys.make', op: 'firm.create', firm: firmA, answer: 'ok' },
    ...by,
  });
  assert.deepEqual(await lineOf('practice.create', requests['practice.create']), {
    ...{ level: 'warn', code: 'keys.make', op: 'practice.create', answer: 'exists' },
    ...{ firm: firmA, practice: a1 },
    ...by,
  });
  assert.deepEqual(await lineOf('leaf.fetch', requests['leaf.fetch']), {
    ...{ level: 'info', code: 'keys.fetch', op: 'leaf.fetch', answer: 'ok', count: 2 },
    ...{ firm: firmA },
    ...by,
  });
  assert.deepEqual(await lineOf('platform_hash.fetch', {}), {
    ...{ level: 'info', code: 'keys.fetch', op: 'platform_hash.fetch', answer: 'ok', count: 1 },
    ...by,
  });
  const read = { ...ofObject, actor: person, reason: 'read', answer: 'ok' };
  for (const op of ['object.new', 'object.open'] as const) {
    assert.deepEqual(await lineOf(op, requests[op]), {
      ...{ level: 'info', code: 'keys.open', op },
      ...read,
      ...by,
    });
  }
  assert.deepEqual(await lineOf('object.open', { ...requests['object.open'], practice: null }), {
    ...{ level: 'info', code: 'keys.open', op: 'object.open' },
    ...Object.fromEntries(Object.entries(read).filter(([name]) => name !== 'practice')),
    ...by,
  });
  assert.deepEqual(await lineOf('object.move', requests['object.move']), {
    ...{ level: 'warn', code: 'keys.refused', op: 'object.move' },
    ...read,
    ...by,
    answer: 'not_allowed',
  });

  // What was refused before the store was asked. What it named is there when it was whole.
  const refused = { level: 'warn', code: 'keys.refused', ms: 2.5 };
  assert.deepEqual(await lineOf('object.move', requests['object.move'], 'api'), {
    ...refused,
    ...read,
    ...{ op: 'object.move', identity: 'api', answer: 'not_allowed' },
  });
  assert.deepEqual(await lineOf('leaf.fetch', requests['leaf.fetch'], 'nobody'), {
    ...refused,
    ...{ op: 'leaf.fetch', firm: firmA, answer: 'not_allowed' },
  });
  assert.deepEqual(await lineOf('leaf.fetch', { firm: 'a text' }), {
    ...refused,
    ...{ op: 'leaf.fetch', identity: 'tester', answer: 'bad_request' },
  });
  assert.deepEqual(await lineOf('a text', {}), {
    ...refused,
    ...{ identity: 'tester', answer: 'bad_request' },
  });
  assert.ok(held.size > 0);
});

test('key service: a page view and a job are told apart by their lines [NFR-KEY-05]', async () => {
  const { service, lines } = serviceOver(bench.store, { identities: everything });
  const named = { ...ofFirm('04'), operation: 'object.open', reference: nowhere };
  await service.serve('tester', { ...named, actor: { user: person } });
  await service.serve('tester', { ...named, actor: { job } });
  const [byPerson, byJob] = lines();
  assert.deepEqual([byPerson?.actor, 'job' in (byPerson ?? {})], [person, false]);
  assert.deepEqual([byJob?.job, 'actor' in (byJob ?? {})], [job, false]);
});

test('key service: no key, no wrapped key and no token is in any line [NFR-KEY-05, NFR-SEC-09]', async () => {
  const { service, text, lines } = serviceOver(bench.store, { identities: everything });
  const secrets: Uint8Array[] = [bench.rootBytes];
  const tokens = [uuid('05'), uuid('06')];
  const serve = async (operation: Operation, fields: object): Promise<Response> => {
    const answer = await service.serve('tester', { operation, ...fields });
    if (!answer.ok) return answer;
    for (const versions of [answer.data, answer.hash]) {
      secrets.push(...(versions?.keys ?? []).map(({ key }) => key));
    }
    if (answer.key) secrets.push(answer.key);
    return answer;
  };
  await serve('leaf.fetch', { firm: firmA });
  await serve('platform_hash.fetch', {});
  for (const objectToken of tokens) {
    const named = { ...ofFirm('00'), objectToken };
    const made = await serve('object.new', named);
    assert.ok(made.ok);
    await serve('object.open', { ...named, reference: made.reference });
    await serve('object.move', { ...named, reference: made.reference, practice: a1 });
    await serve('object.move', { ...named, reference: made.reference, practice: a1 });
    await serve('object.open', { ...named, reference: objectToken.toUpperCase() });
    await service.serve('nobody', { operation: 'object.new', ...named });
  }
  secrets.push(...bench.wrapped());
  assert.ok(secrets.length > 20 && lines().length === 14);
  for (const form of [...secrets.flatMap(formsOf), ...tokens]) {
    assert.ok(!text().includes(form), 'a line holds a secret');
  }
});

/** Stores that give a key of every kind, whose bytes the test still holds. */
function giving(fill?: Buffer): { store: KeyStore; bytes: () => Buffer[] } {
  const { held, leaf } = holding();
  const objects = new Map<string, Buffer>();
  const object = (name: string): Buffer => {
    const bytes = fill === undefined ? randomBytes(32) : Buffer.from(fill);
    objects.set(name, bytes);
    return bytes;
  };
  const store = storeOf({
    leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: leaf('hash', fill) }),
    platformHashKeys: () => Promise.resolve({ ok: true, hash: leaf('hash', fill) }),
    newObjectKey: () => Promise.resolve({ ok: true, reference, key: object('new') }),
    openObjectKey: () => Promise.resolve({ ok: true, key: object('open') }),
  });
  return { store, bytes: () => [...held.values(), ...objects.values()] };
}
const giveKeys = ['leaf.fetch', 'platform_hash.fetch', 'object.new', 'object.open'] as const;

test('key service: without its line no key is given, and its bytes are overwritten [NFR-KEY-05, NFR-KEY-09]', async () => {
  for (const operation of giveKeys) {
    const { store, bytes } = giving();
    let tries = 0;
    const service = keyService({
      store,
      identities: everything,
      now: () => 0,
      log: () => {
        tries += 1;
        throw new Error('the disk is full');
      },
    });
    const answer = await service.serve('tester', { operation, ...requests[operation] });
    assert.deepEqual(answer, no('unavailable'), operation);
    assert.equal(tries, 1);
    assert.ok(bytes().length > 0 && bytes().every(isNought), operation);
    // A refusal that cannot be written is no refusal that was judged.
    assert.deepEqual(await service.serve('nobody', {}), no('unavailable'));
  }
});

test('key service: only the bytes that are given are left whole [NFR-KEY-09]', async () => {
  for (const operation of giveKeys) {
    const { store, bytes } = giving();
    const { service } = serviceOver(store, { identities: everything });
    const answer = await service.serve('tester', { operation, ...requests[operation] });
    assert.ok(answer.ok);
    assert.ok(bytes().length > 0 && !bytes().some(isNought), operation);
  }
  // The store broke while the second of two keys was read: the first is overwritten.
  const { held, leaf } = holding();
  const broken: LeafKeys = {
    newest: 1,
    keys: () => {
      throw new RangeError('a mistake of ours');
    },
  };
  const { service, lines } = serviceOver(
    storeOf({ leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: broken }) }),
  );
  const fetch = { operation: 'leaf.fetch', firm: firmA };
  await assert.rejects(service.serve('api', fetch), RangeError);
  assert.ok(isNought(held.get('data')));
  const [line] = lines();
  assert.deepEqual(
    [lines().length, line?.level, line?.code, line?.answer],
    [1, 'error', 'keys.fetch', 'unavailable'],
  );
});

test('key service: a key of noughts is never given [NFR-KEY-05]', async () => {
  for (const operation of giveKeys) {
    const { store, bytes } = giving(Buffer.alloc(32));
    const { service, lines } = serviceOver(store, { identities: everything });
    const answer = await service.serve('tester', { operation, ...requests[operation] });
    assert.deepEqual(answer, no('unavailable'), operation);
    assert.ok(bytes().every(isNought), 'nor is the good key that was read before it left');
    const [line] = lines();
    assert.deepEqual(
      [lines().length, line?.level, line?.code, line?.answer, line?.op, 'count' in (line ?? {})],
      [1, 'error', 'keys.zero', 'unavailable', operation, false],
    );
  }
  // One bit is enough to be a key.
  const almost = Buffer.alloc(32);
  almost[31] = 1;
  const { service } = serviceOver(giving(almost).store, { identities: everything });
  assert.ok((await service.serve('tester', { operation: 'platform_hash.fetch' })).ok);
});

test('key service: a key that does not open is told in the log, and not to the caller [SR-P4-045]', async () => {
  const own = await newBench();
  let statements = 0;
  const { service, lines } = serviceOver(
    own.over(() => (statements += 1)),
    { identities: everything },
  );
  const serve = (operation: Operation, fields: object): Promise<Response> =>
    service.serve('tester', { operation, ...fields });
  const last = (): unknown[] => {
    const line = lines().at(-1);
    return [line?.level, line?.code, line?.op, line?.firm, line?.answer];
  };
  await own.store.createPlatform();
  await serve('firm.create', { firm: firmA });
  await serve('practice.create', { firm: firmA, practice: a1 });
  const made = await serve('object.new', ofFirm('01'));
  assert.ok(made.ok);

  const counted = async (firm: string): Promise<unknown[]> => {
    statements = 0;
    const answer = await serve('leaf.fetch', { firm });
    return [answer, statements];
  };
  const absent = await counted(nowhere);
  assert.deepEqual(absent[0], no('not_found'));
  assert.deepEqual(last(), ['warn', 'keys.fetch', 'leaf.fetch', nowhere, 'not_found']);
  own.turn('leaf_key', `firm = '${firmA}' AND kind = 'data'`);
  const before = lines().length;
  assert.deepEqual(await counted(firmA), absent);
  assert.equal(lines().length, before + 1);
  assert.deepEqual(last(), ['error', 'keys.unopenable', 'leaf.fetch', firmA, 'not_found']);

  // And wherever else it is met.
  own.turn('wrapping_key', `kind = 'firm' AND firm = '${firmA}'`);
  for (const [operation, fields] of [
    ['practice.create', { firm: firmA, practice: a2 }],
    ['object.new', ofFirm('02')],
    ['object.open', { ...ofFirm('01'), reference: made.reference }],
    ['object.move', { ...ofFirm('01'), practice: a1, reference: made.reference }],
  ] as const) {
    assert.deepEqual(await serve(operation, fields), no('not_found'));
    assert.deepEqual(last(), ['error', 'keys.unopenable', operation, firmA, 'not_found']);
  }
  own.turn('leaf_key', "kind = 'platform_hash'");
  assert.deepEqual(await serve('platform_hash.fetch', {}), no('not_found'));
  assert.deepEqual(last(), [
    ...['error', 'keys.unopenable', 'platform_hash.fetch', undefined, 'not_found'],
  ]);
});

test('key service: a leaf key whose row is lost raises the alarm, and a firm never made does not [SR-P4-047]', async () => {
  const own = await newBench();
  const { service, lines } = serviceOver(own.store);
  const fetch = async (firm: string): Promise<unknown[]> => {
    const answer = await service.serve('api', { operation: 'leaf.fetch', firm });
    assert.deepEqual(answer, no('not_found'));
    const line = lines().at(-1);
    return [line?.level, line?.code];
  };
  await service.serve('api', { operation: 'firm.create', firm: firmA });
  const lose = (kind: string): string =>
    own.sql(`SET session_replication_role = 'replica';
      DELETE FROM keys.leaf_key WHERE firm = '${firmA}' AND kind = '${kind}'`);
  lose('hash');
  assert.deepEqual(await fetch(firmA), ['error', 'keys.unopenable']);
  lose('data');
  assert.deepEqual(await fetch(firmA), ['error', 'keys.unopenable']);
  assert.deepEqual(await fetch(firmB), ['warn', 'keys.fetch']);
});

test('key service: a root that is missing is told from a lost database in the log alone [ADR-021]', async () => {
  for (const [refusal, level, code] of [
    [{ reason: 'no_root' }, 'error', 'keys.no_root'],
    [{ reason: 'unavailable', why: 'away' }, 'warn', 'keys.fetch'],
  ] as const) {
    const { service, lines } = serviceOver(
      storeOf({ leafKeys: () => Promise.resolve({ ok: false, ...refusal }) }),
    );
    const answer = await service.serve('api', { operation: 'leaf.fetch', firm: firmA });
    assert.deepEqual(answer, no('unavailable'));
    const [{ time, ...line } = {}] = lines();
    assert.equal(typeof time, 'string');
    assert.deepEqual(line, {
      ...{ level, service: 'keys', build: 'dev', code, op: 'leaf.fetch', firm: firmA },
      ...{ identity: 'api', ms: 0, answer: 'unavailable' },
    });
  }
});

test("key service: the store's own error comes out when its line cannot be written either [NFR-KEY-09]", async () => {
  const { held, leaf } = holding();
  const mistake = new RangeError('a mistake of ours');
  const broken: LeafKeys = {
    newest: 1,
    keys: () => {
      throw mistake;
    },
  };
  let tries = 0;
  const service = keyService({
    store: storeOf({
      leafKeys: () => Promise.resolve({ ok: true, data: leaf('data'), hash: broken }),
    }),
    identities,
    now: () => 0,
    log: () => {
      tries += 1;
      throw new Error('the disk is full');
    },
  });
  await assert.rejects(
    service.serve('api', { operation: 'leaf.fetch', firm: firmA }),
    (error) => error === mistake,
  );
  assert.equal(tries, 1);
  assert.ok(isNought(held.get('data')));
});

test('key service: what is granted cannot be changed while it runs [ADR-021, NFR-KEY-04]', async () => {
  const { api } = identities;
  assert.ok(api);
  for (const change of [
    () => (api.operations as Operation[]).push('object.open'),
    () => (api.leaf as string[]).push('data'),
    () => ((api as { leaf: object }).leaf = []),
    () => ((identities as Record<string, Grant>).other = api),
  ]) {
    assert.throws(change, TypeError);
  }

  // A table that is passed in is read once, when the service is made.
  const operations: Operation[] = ['leaf.fetch'];
  const leaf: ('data' | 'hash')[] = ['data'];
  const table: Record<string, Grant> = { one: { operations, leaf } };
  const { service } = serviceOver(bench.store, { identities: table });
  operations.push('platform_hash.fetch');
  leaf.push('hash');
  table.two = { operations, leaf };
  const fetch = { operation: 'leaf.fetch', firm: firmA };
  assert.deepEqual(Object.keys(await service.serve('one', fetch)).sort(), ['data', 'ok']);
  assert.deepEqual(await service.serve('two', fetch), no('not_allowed'));
  const platform = { operation: 'platform_hash.fetch' };
  assert.deepEqual(await service.serve('one', platform), no('not_allowed'));
  table.one = { operations: [], leaf: [] };
  assert.ok((await service.serve('one', fetch)).ok);
});

test('key service: a firm is made once, and a practice only for a firm that is there [SR-P4-045]', async () => {
  const own = await newBench();
  const { service } = serviceOver(own.store);
  const serve = (operation: Operation, fields: object): Promise<Response> =>
    service.serve('api', { operation, ...fields });
  assert.deepEqual(await serve('practice.create', { firm: firmA, practice: a1 }), no('not_found'));
  assert.deepEqual(await serve('leaf.fetch', { firm: firmA }), no('not_found'));

  // Fetched between the making of its two leaf keys: nothing yet, and then both.
  const seen: string[] = [];
  const slow = own.over(async (_text, number) => {
    if (number > 1) seen.push(said(await serve('leaf.fetch', { firm: firmA })));
  });
  const making = await serviceOver(slow).service.serve('api', {
    operation: 'firm.create',
    firm: firmA,
  });
  assert.deepEqual(making, { ok: true });
  assert.deepEqual(seen, ['not_found', 'not_found', 'not_found']);
  const fetched = await serve('leaf.fetch', { firm: firmA });
  assert.ok(fetched.ok && fetched.data && fetched.hash);

  assert.deepEqual(await serve('firm.create', { firm: firmA }), no('exists'));
  assert.deepEqual(await serve('practice.create', { firm: firmA, practice: a1 }), { ok: true });
  assert.deepEqual(await serve('practice.create', { firm: firmA, practice: a1 }), no('exists'));
  await serve('firm.create', { firm: firmB });
  assert.deepEqual(await serve('practice.create', { firm: firmB, practice: a1 }), no('not_found'));
});

test('key service: two hundred firms at once are each answered [NFR-KEY-05]', async () => {
  const own = await newBench();
  const { service, lines } = serviceOver(own.store);
  const firms = Array.from({ length: 200 }, (_, index) => uuid(`c${index.toString(16)}`));
  const all = (operation: Operation): Promise<Response[]> =>
    Promise.all(firms.map((firm) => service.serve('api', { operation, firm })));
  for (const operation of ['firm.create', 'leaf.fetch'] as const) {
    assert.deepEqual(new Set((await all(operation)).map(said)), new Set(['ok']), operation);
  }
  const keys = (await all('leaf.fetch')).map((answer) =>
    Buffer.from(answer.ok ? (answer.data?.keys[0]?.key ?? []) : []).toString('hex'),
  );
  assert.equal(new Set(keys).size, 200);
  assert.equal(new Set(lines().map(({ firm }) => firm)).size, 200);
});

test('key service: a database that is lost in a call is unavailable, and right when it is back [SR-P4-045]', async () => {
  const own = await newBench();
  await own.store.createFirm(firmA);
  let isCut = false;
  const cut = own.over((_text, number) => {
    if (isCut && number === 2) own.stop();
  });
  const { service, lines } = serviceOver(cut);
  const fetch = { operation: 'leaf.fetch', firm: firmA };
  assert.equal(said(await service.serve('api', fetch)), 'ok');
  isCut = true;
  assert.deepEqual(await service.serve('api', fetch), no('unavailable'));
  assert.deepEqual(await service.serve('api', fetch), no('unavailable'));
  isCut = false;
  own.start();
  const again = await service.serve('api', fetch);
  assert.ok(again.ok && again.data && again.hash);
  assert.deepEqual(
    lines().map((line) => [line.level, line.code, line.answer]),
    [
      ['info', 'keys.fetch', 'ok'],
      ['warn', 'keys.fetch', 'unavailable'],
      ['warn', 'keys.fetch', 'unavailable'],
      ['info', 'keys.fetch', 'ok'],
    ],
  );
});
