import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRequest } from './request.ts';
import { a1, firmA, job, person, uuid } from './test-support/bench.ts';

const objectToken = uuid('71');
const reference = uuid('72');
const asked = { component: 'file_service', actor: { user: person }, reason: 'read' };
const whole = {
  'firm.create': { firm: firmA },
  'practice.create': { firm: firmA, practice: a1 },
  'leaf.fetch': { firm: firmA },
  'platform_hash.fetch': {},
  'object.new': { firm: firmA, practice: a1, objectToken, ...asked },
  'object.open': { firm: firmA, practice: a1, objectToken, reference, ...asked },
  'object.move': { firm: firmA, practice: a1, objectToken, reference, ...asked },
};

test('key service: a request is read when it names all that its operation asks for [SR-P4-046]', () => {
  for (const [operation, fields] of Object.entries(whole)) {
    const request = { operation, ...fields };
    assert.deepEqual(readRequest(request), { operation, request }, operation);
  }
  for (const operation of ['object.new', 'object.open'] as const) {
    const ofFirm = { operation, ...whole[operation], practice: null };
    assert.deepEqual(readRequest(ofFirm), { operation, request: ofFirm });
  }
  for (const more of [{ actor: { job } }, { reason: 'write' }, { reason: 'release' }]) {
    const request = { operation: 'object.open', ...whole['object.open'], ...more };
    assert.deepEqual(readRequest(request).request, request);
  }
});

test('key service: a request that lacks a field, has one more or one of a wrong form is not read [SR-P4-046]', () => {
  const wrongUuids = [
    '',
    null,
    undefined,
    1,
    [firmA],
    { user: firmA },
    firmA.toUpperCase(),
    `{${firmA}}`,
    `${firmA} `,
    `${firmA}\n`,
    firmA.replaceAll('-', ''),
    // One letter short, and one long.
    firmA.slice(1),
    `${firmA}0`,
  ];
  const wrongWords = ['', null, 'read ', 'Read', 'other', 'toString', ['read'], 'r'.repeat(10_000)];
  const wrong: Record<string, unknown[]> = {
    firm: wrongUuids,
    practice: wrongUuids,
    objectToken: wrongUuids,
    reference: wrongUuids,
    component: wrongWords,
    reason: wrongWords,
    actor: [
      ...wrongUuids,
      person,
      {},
      { user: person, job },
      { user: null },
      { job: person.toUpperCase() },
      { person },
      new Proxy({ user: person }, {}),
      Object.create({ user: person }),
    ],
  };
  const many = Object.fromEntries(
    Array.from({ length: 10_000 }, (_, index) => [`field${String(index)}`, 1]),
  );
  let refused = 0;
  for (const [operation, fields] of Object.entries(whole)) {
    const good: Record<string, unknown> = { operation, ...fields };
    const refuses = (request: unknown, what: string): void => {
      assert.deepEqual(readRequest(request), { operation, request: undefined }, what);
      refused += 1;
    };
    for (const name of Object.keys(fields)) {
      refuses(
        Object.fromEntries(Object.entries(good).filter(([one]) => one !== name)),
        `${operation} without ${name}`,
      );
      for (const value of wrong[name] ?? assert.fail(name)) {
        const isOfFirm = name === 'practice' && value === null;
        if (isOfFirm && (operation === 'object.new' || operation === 'object.open')) continue;
        refuses({ ...good, [name]: value }, `${operation} ${name} ${JSON.stringify(value)}`);
      }
    }
    for (const name of ['then', 'key', 'toString', 'firms']) {
      refuses({ ...good, [name]: 1 }, `${operation} with ${name}`);
    }
    refuses({ ...many, ...good }, `${operation} with 10,000 fields more`);
  }
  assert.ok(refused > 250);
});

test('key service: what is no plain object has no operation, and nothing of it is run [SR-P4-046]', () => {
  let ran = 0;
  const running = (): never => {
    ran += 1;
    throw new Error('it was run');
  };
  const good = { operation: 'leaf.fetch', firm: firmA };
  const handler = new Proxy({}, { get: () => running });
  for (const request of [
    undefined,
    null,
    'leaf.fetch',
    1,
    [good],
    Object.assign([], good),
    () => good,
    new Proxy(good, {}),
    new Proxy(good, handler),
    Object.assign(Object.create({ firm: firmA }) as object, good),
    Object.assign(Object.create(null) as object, good),
    new Map(Object.entries(good)),
    {},
    { ...good, [Symbol('firm')]: 1 },
    Object.defineProperty({ firm: firmA }, 'operation', { get: running, enumerable: true }),
    ...['leaf.fetch ', 'Leaf.fetch', 'leaf', '', 'toString', '__proto__', null, ['leaf.fetch']].map(
      (operation) => ({ ...good, operation }),
    ),
  ]) {
    assert.deepEqual(readRequest(request), { operation: undefined, request: undefined });
  }
  assert.deepEqual(
    readRequest(
      Object.defineProperty({ operation: 'leaf.fetch' }, 'firm', {
        get: running,
        enumerable: true,
      }),
    ),
    { operation: undefined, request: undefined },
  );
  assert.equal(ran, 0);
});
