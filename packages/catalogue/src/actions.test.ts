import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogue, defineAction, type Action } from './index.ts';
import { noteAdd, noteRead, noteSweep, problemsIn, sampleActions } from './test-support/samples.ts';

const classes = ['change', 'view', 'list', 'export', 'other'] as const;
const classList = 'change, view, list, export, other';

/** An action that nobody has to name. */
const plain = {
  code: 'sample.one',
  class: 'change',
  detailKeys: ['replay'],
  writtenBy: 'function',
};

/** What is wrong with `plain` after a change. */
const wrongAction = (change: object): string[] =>
  problemsIn([], [{ ...plain, ...change }]).map((problem) =>
    problem.replace(/^action sample\.one: /, ''),
  );

/** `plain` without one of its fields. */
const without = (field: string): object =>
  Object.fromEntries(Object.entries(plain).filter(([key]) => key !== field));

/** The problems of one entry and of the one action that it names. */
const named = (entry: object, action: object = {}): string[] =>
  problemsIn(
    [{ ...entry, name: 'sample.act', audit: { action: 'sample.one' } }],
    [{ code: 'sample.one', class: 'change', detailKeys: ['replay'], ...action }],
  );

const failing = (key: string): PropertyDescriptor & ThisType<unknown> => ({
  enumerable: true,
  get: () => assert.fail(`The catalogue asked for ${key}.`),
});
const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

test('catalogue: an operation names an action that is declared, of its kind [ADR-005]', () => {
  assert.deepEqual(named(noteAdd), []);
  // The second is a name that every object has.
  for (const action of ['sample.other', 'constructor']) {
    assert.deepEqual(problemsIn([{ ...noteAdd, audit: { action } }], []), [
      `sample.note_add: its audit action "${action}" is not declared; declare it with defineAction`,
    ]);
  }
  assert.deepEqual(named(noteAdd, { retired: true }), [
    'sample.act: its audit action "sample.one" is retired; name one that is in use',
  ]);
  assert.deepEqual(named(noteAdd, { retired: false }), []);

  const read = ['view', 'list', 'export', 'other'];
  const change = ['change', 'other'];
  let pairs = 0;
  for (const [entry, kind, rule, right] of [
    [noteRead, 'read', 'a read writes view, list, export or other', read],
    [noteAdd, 'change', 'a change writes change or other', change],
    [noteSweep, 'system', 'a system act writes change or other', change],
  ] as const) {
    assert.equal(entry.kind, kind);
    for (const one of classes) {
      pairs += 1;
      assert.deepEqual(
        named(entry, { class: one }),
        right.includes(one)
          ? []
          : [`sample.act: its audit action "sample.one" is of the class ${one}; ${rule}`],
        `${kind} ${one}`,
      );
    }
  }
  assert.equal(pairs, 15);

  // A read without an event needs no action.
  assert.deepEqual(problemsIn([{ ...noteRead, audit: { none: 'public_status' } }], []), []);
  // What is wrong with an action, or with a kind, is told once and not again by its entry.
  assert.deepEqual(named(noteAdd, { class: 'write' }), [
    `action sample.one: its class is not on the list; write one of ${classList}`,
  ]);
  assert.deepEqual(named({ ...noteAdd, kind: 'write' }), [
    'sample.act: its kind is not on the list; write one of read, change, system',
  ]);
});

test('catalogue: an action of a keyed change may say that it was replayed [ADR-040]', () => {
  const lacks =
    'sample.act: its audit action "sample.one" does not list the detail replay; add it: a keyed change says there that it was replayed';
  for (const kind of ['change', 'system']) {
    for (const detailKeys of [['replay'], ['a', 'replay', 'b']]) {
      assert.deepEqual(named({ ...noteAdd, kind }, { detailKeys }), []);
    }
    for (const detailKeys of [[], ['replayed', 'a']]) {
      assert.deepEqual(named({ ...noteAdd, kind }, { detailKeys }), [lacks]);
    }
  }
  // What has no key of a client is never replayed to one.
  assert.deepEqual(named(noteSweep, { detailKeys: [] }), []);
  assert.deepEqual(named(noteRead, { class: 'view', detailKeys: [] }), []);
  assert.deepEqual(
    named({ ...noteRead, idempotency: 'client_key' }, { class: 'view', detailKeys: [] }),
    ['sample.act: a read has no key against a second run; write idempotency none'],
  );
  assert.equal(named(noteAdd, { class: 'view', detailKeys: [] }).length, 2);
});

test('catalogue: an action is used, or retired, never forgotten [ADR-005]', () => {
  const unused = { code: 'sample.one', class: 'change', detailKeys: [] };
  const forgotten =
    'action sample.one: no operation names it; write retired: true if none does any more, or writtenBy: "function" if a function writes it';
  assert.deepEqual(problemsIn([], [unused]), [forgotten]);
  assert.deepEqual(problemsIn([], [{ ...unused, retired: false }]), [forgotten]);
  assert.deepEqual(problemsIn([noteRead], [...sampleActions, unused]), [forgotten]);
  assert.deepEqual(problemsIn([], [{ ...unused, retired: true }]), []);
  assert.deepEqual(problemsIn([], [{ ...unused, writtenBy: 'function' }]), []);
  assert.deepEqual(problemsIn([], [{ ...unused, retired: true, writtenBy: 'function' }]), []);
  const naming = (name: string): object => ({
    ...noteSweep,
    name,
    audit: { action: 'sample.one' },
  });
  assert.deepEqual(problemsIn([naming('sample.a')], [unused]), []);
  assert.deepEqual(problemsIn([naming('sample.a'), naming('sample.b')], [unused]), []);
});

test('catalogue: an action has a code, a class and the details it may say [ADR-005]', () => {
  assert.deepEqual(wrongAction({}), []);
  for (const one of classes) assert.deepEqual(wrongAction({ class: one }), []);

  const codeForm =
    'its code is not of the right form; write small letters, digits, dots and underscores, at most 63';
  for (const [code, place] of [
    ['Sample', 'action 1 ("Sample")'],
    ['1a', 'action 1 ("1a")'],
    ['', 'action 1 ("")'],
    ['a-b', 'action 1 ("a-b")'],
    ['a\n', 'action 1 ("a\\n")'],
    [`a${'b'.repeat(63)}`, `action 1 ("a${'b'.repeat(63)}")`],
    [7, 'action 1'],
    [null, 'action 1'],
  ] as const) {
    assert.deepEqual(wrongAction({ code }), [`${place}: ${codeForm}`]);
  }
  assert.deepEqual(wrongAction({ code: `a${'b'.repeat(62)}` }), []);

  for (const wrong of ['write', '', null, 1, ['view']]) {
    assert.deepEqual(wrongAction({ class: wrong }), [
      `its class is not on the list; write one of ${classList}`,
    ]);
  }

  const keys = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `key_${String(index)}`);
  assert.deepEqual(wrongAction({ detailKeys: [] }), []);
  assert.deepEqual(wrongAction({ detailKeys: keys(20) }), []);
  assert.deepEqual(wrongAction({ detailKeys: keys(21) }), [
    'its detailKeys names more than 20 keys; name fewer',
  ]);
  assert.deepEqual(wrongAction({ detailKeys: ['a', 'b', 'a', 'a'] }), [
    'its detailKeys repeats "a"; name it once',
  ]);
  assert.deepEqual(wrongAction({ detailKeys: [`a${'b'.repeat(39)}`] }), []);
  const keyForm = 'write small letters, digits and underscores, at most 40';
  for (const key of ['Key', '1a', '', 'a.b', 'a b', '_a', 'a\n', `a${'b'.repeat(40)}`]) {
    assert.deepEqual(wrongAction({ detailKeys: ['a', key] }), [
      `its detailKeys names ${JSON.stringify(key)}, not of the right form; ${keyForm}`,
    ]);
  }
  assert.deepEqual(wrongAction({ detailKeys: [1] }), [
    `its detailKeys names a value of the type number, not of the right form; ${keyForm}`,
  ]);
  for (const detailKeys of ['replay', null, { replay: true }]) {
    assert.deepEqual(wrongAction({ detailKeys }), [
      'its detailKeys is not a list; write [] when it has none',
    ]);
  }

  for (const retired of ['yes', 1, null]) {
    assert.deepEqual(wrongAction({ retired }), [
      'its retired is not a yes or no; write true, or leave it out',
    ]);
  }
  for (const writtenBy of ['operation', true, null]) {
    assert.deepEqual(wrongAction({ writtenBy }), [
      'its writtenBy is not on the list; write function, or leave it out',
    ]);
  }
  for (const field of ['classs', 'detail_keys', 'toString']) {
    assert.deepEqual(wrongAction({ [field]: 'view' }), [
      `"${field}" is not a field of an action; take it out, or correct its name`,
    ]);
  }

  const twice = 'it is declared more than once; give each action a code of its own';
  assert.deepEqual(problemsIn([], [plain, sampleActions[0], { ...plain, class: 'view' }, plain]), [
    `action sample.one: ${twice}`,
    `action sample.one: ${twice}`,
  ]);

  // An entry is held to the first of the two.
  assert.deepEqual(
    problemsIn(
      [{ ...noteAdd, audit: { action: 'sample.one' } }],
      [plain, { ...plain, class: 'view' }],
    ),
    [`action sample.one: ${twice}`],
  );

  // @ts-expect-error The class is left out.
  const noClass: Action = without('class') as Omit<Action, 'class'>;
  // @ts-expect-error A field that no action has.
  const unknown = defineAction({ code: 'a', class: 'view', detailKeys: [], why: 'text' });
  assert.equal(problemsIn([], [noClass, unknown]).length, 2);
});

test('catalogue: an action is a plain object of its own written fields, and nothing throws [ADR-005]', () => {
  for (const field of ['code', 'class', 'detailKeys']) {
    const label = field === 'code' ? 'action 1' : 'action sample.one';
    const expected = [`${label}: ${field} is left out; write it`];
    assert.deepEqual(problemsIn([], [without(field)]), expected);
    assert.deepEqual(problemsIn([], [{ ...plain, [field]: undefined }]), expected);
  }
  for (const field of Object.keys({ ...plain, retired: true })) {
    const label = field === 'code' ? 'action 1' : 'action sample.one';
    const whole = { ...plain, retired: true };
    assert.deepEqual(problemsIn([], [Object.defineProperty({ ...whole }, field, failing(field))]), [
      `${label}: it computes its field "${field}"; write the value itself`,
    ]);
    assert.deepEqual(
      problemsIn([], [Object.defineProperty({ ...whole }, field, { enumerable: false })]),
      [`${label}: it hides its field "${field}"; write it as an ordinary field`],
    );
  }
  assert.deepEqual(problemsIn([], [Object.create(plain)]), [
    'action 1: class is left out; write it',
    'action 1: code is left out; write it',
    'action 1: detailKeys is left out; write it',
    'action 1: it is not a plain object; write it as { ... }, without a class',
  ]);

  const hole = ['a'];
  hole.length = 2;
  for (const detailKeys of [hole, Object.defineProperty(['a'], 0, failing('0'))]) {
    assert.deepEqual(wrongAction({ detailKeys }), [
      'its detailKeys is not a plain list; write [a, b], with no hole, getter or other key in it',
    ]);
  }

  const no = 'it is not an action; declare it with defineAction';
  const unreadable = 'it cannot be read; declare it as a plain object with defineAction';
  const holes: unknown[] = [plain];
  holes.length = 2;
  assert.deepEqual(problemsIn([], holes), [`action 2: ${no}`]);
  assert.deepEqual(problemsIn([], [null, 'sample.two', [plain]]), [
    `action 1: ${no}`,
    `action 2: ${no}`,
    `action 3: ${no}`,
  ]);
  const throwing = new Proxy({ ...plain }, { ownKeys: () => assert.fail('It was asked.') });
  for (const action of [
    revoked(),
    throwing,
    new Proxy({ ...plain }, {}),
    { ...plain, detailKeys: new Proxy([], {}) },
    { ...plain, detailKeys: revoked() },
  ]) {
    assert.deepEqual(problemsIn([], [sampleActions[0], action]), [`action 2: ${unreadable}`]);
  }

  const failingList = new Proxy([plain], { get: () => assert.fail('It was asked.') });
  const noList = 'catalogue: it was given no list of actions; give it a list of them';
  for (const actions of [undefined, null, 'text', {}, new Set([plain]), revoked(), failingList]) {
    assert.deepEqual(problemsIn([noteRead], actions), [noList]);
    assert.deepEqual(problemsIn(null, actions), [
      'catalogue: it was given no list; give it a list of entries',
      noList,
    ]);
  }
  // The problems of both lists are told together.
  assert.deepEqual(problemsIn([null], [{ ...plain, class: 'write' }]), [
    `action sample.one: its class is not on the list; write one of ${classList}`,
    'entry 1: it is not an entry; declare it with defineOperation',
  ]);
});

test('catalogue: neither list is read by running anything of it [ADR-005, ADR-006]', () => {
  let asked = 0;
  const counted = (item: unknown) => () => {
    asked += 1;
    return item;
  };
  const read = (hold: (item: unknown) => unknown): [string[], string[]] => [
    problemsIn(hold(noteRead), sampleActions),
    problemsIn([], hold(plain)),
  ];

  // An iterator of the list's own could give the check one thing and hold another.
  const iterating = (item: unknown): unknown =>
    Object.assign([item], {
      [Symbol.iterator]: counted([null].values()),
      map: counted([]),
    });
  assert.deepEqual(read(iterating), [[], []]);
  class Own extends Array<unknown> {
    override [Symbol.iterator](): ArrayIterator<unknown> {
      asked += 1;
      return [null].values();
    }
  }
  assert.deepEqual(
    read((item) => {
      const list = new Own();
      list.push(item);
      return list;
    }),
    [[], []],
  );
  // An item that is computed is none, wherever it stands and whatever it would give.
  const computing = (item: unknown): unknown =>
    Object.defineProperty([null], 0, { enumerable: true, get: counted(item) });
  assert.deepEqual(read(computing), [
    ['entry 1: it is not an entry; declare it with defineOperation'],
    ['action 1: it is not an action; declare it with defineAction'],
  ]);
  // What a hole would inherit is not in the list.
  const inheriting = (item: unknown): unknown =>
    Object.setPrototypeOf(
      new Array<unknown>(1),
      Object.assign(Object.create(Array.prototype) as object, [item]),
    );
  assert.deepEqual(read(inheriting), read(computing));

  // A proxy can answer otherwise the next time, and a list of more than 10,000 is none.
  const noEntries = ['catalogue: it was given no list; give it a list of entries'];
  const noActions = ['catalogue: it was given no list of actions; give it a list of them'];
  const watching = (item: unknown): unknown =>
    new Proxy([item], { get: counted(1), getOwnPropertyDescriptor: counted(undefined) as never });
  assert.deepEqual(read(watching), [noEntries, noActions]);
  for (const length of [10_001, 4_000_000_000]) {
    assert.deepEqual(
      read(() => new Array<unknown>(length)),
      [noEntries, noActions],
    );
  }
  assert.equal(problemsIn(new Array(10_000), []).length, 10_000);
  assert.equal(asked, 0);
});

test('catalogue: an action does not change after it was declared, nor after it was registered', () => {
  const isLocked = (action: { detailKeys: readonly string[] }): void => {
    assert.throws(() => Object.assign(action, { class: 'view' }), TypeError);
    assert.throws(() => Object.assign(action, { another: 1 }), TypeError);
    assert.throws(() => Object.assign(action.detailKeys, { 0: 'other' }), TypeError);
  };
  const declared: Action = {
    code: 'sample.two',
    class: 'view',
    detailKeys: ['count'],
    retired: true,
  };
  assert.equal(defineAction(declared), declared);
  isLocked(declared);
  // It checks nothing, and asks nothing for its value.
  const computed = Object.defineProperty({ ...declared }, 'code', failing('code'));
  assert.equal(defineAction(computed), computed);

  // An action made without defineAction is checked the same, and held from then on.
  const loose = { ...plain, detailKeys: ['replay'] };
  assert.equal(problemsIn([], [loose, null]).length, 1);
  loose.detailKeys.push('count');
  const registry = catalogue([], [loose, declared]);
  assert.ok(registry.ok);
  isLocked(loose);
  assert.deepEqual(Object.keys(registry.actions), ['sample.one', 'sample.two']);
  assert.equal(registry.actions['sample.one'], loose);
  assert.equal(Object.getPrototypeOf(registry.actions), null);
  assert.throws(() => Object.assign(registry.actions, { 'sample.three': loose }), TypeError);
});
