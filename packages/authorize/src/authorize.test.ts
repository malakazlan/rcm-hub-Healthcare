import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  callers,
  catalogue,
  firmStates,
  type Caller,
  type FirmState,
  type Target,
} from '@rcm/catalogue';
import * as exported from './index.ts';
import { authorize, reasons, type Call, type Subject, type Verdict } from './index.ts';
import { good, noteRead, registered, subject, unchecked } from './test-support/samples.ts';

const allowed: Verdict = { allowed: true };
const refusedFor = {
  unknown_operation: { allowed: false, answer: 'not_found', reason: 'unknown_operation' },
  caller: { allowed: false, answer: 'not_found', reason: 'caller' },
  firm_state: { allowed: false, answer: 'firm_state', reason: 'firm_state' },
  permission: { allowed: false, answer: 'refused', reason: 'permission' },
  scope: { allowed: false, answer: 'not_found', reason: 'scope' },
  freshness: { allowed: false, answer: 'reauthenticate', reason: 'freshness' },
  defect: { allowed: false, answer: 'refused', reason: 'defect' },
} as const satisfies Record<string, Verdict>;

/** The verdict on the good call with these fields changed, past the types where a test needs it. */
const on = (change: Partial<Record<keyof Call, unknown>>): Verdict =>
  authorize({ ...good, ...change } as Call);
/** The same, with fields of the person changed. */
const as = (
  change: Partial<Record<keyof Subject, unknown>>,
  rest: Partial<Record<keyof Call, unknown>> = {},
): Verdict => on({ ...rest, subject: { ...subject, ...change } });

const marked = (...marks: string[]): Subject['permissions'] =>
  marks.map((mark) => ({ name: 'sample.note.read', mark }));

const anyOf = registered({ permission: { anyOf: ['sample.note.edit', 'sample.note.read'] } });
const forNone = registered({
  permission: { none: 'public_status' },
  audit: { none: 'public_status' },
});

/** A value whose every read fails, as a getter or a proxy can. */
const trap = (): never => {
  throw new Error('This cannot be read.');
};

test('authorize: nothing is allowed that no permission allows, and an error refuses [SR-P2-050]', () => {
  assert.deepEqual(on({}), allowed);
  assert.deepEqual(on(anyOf), allowed);
  assert.deepEqual(as({ permissions: [] }, forNone), allowed);

  assert.deepEqual(as({ permissions: [] }), refusedFor.permission);
  assert.deepEqual(as({ permissions: [] }, anyOf), refusedFor.permission);
  for (const name of [
    '',
    'sample.note.edit',
    'sample.note',
    'sample.note.read ',
    'SAMPLE.NOTE.READ',
  ]) {
    const permissions = [{ name, mark: 'firm' }];
    assert.deepEqual(as({ permissions }), refusedFor.permission, name);
  }
  assert.deepEqual(
    as({ permissions: [{ name: 'sample.note.add', mark: 'firm' }] }, anyOf),
    refusedFor.permission,
  );

  const failing: Record<string, Verdict> = {
    'no call': authorize(null as unknown as Call),
    'permissions that cannot be read': on({
      subject: Object.defineProperty({ ...subject }, 'permissions', { get: trap }),
    }),
    'a subject that cannot be read': on({ subject: new Proxy({}, { get: trap }) }),
    'a target that cannot be read': on({ target: new Proxy({}, { get: trap }) }),
    'a call that cannot be read': authorize(new Proxy(good, { get: trap })),
    'a find that throws': on({ registry: { ...good.registry, find: trap } }),
    'no registry': on({ registry: null }),
    'no operation': on({ operation: null }),
  };
  assert.equal(Object.keys(failing).length, 8);
  for (const [what, verdict] of Object.entries(failing)) {
    assert.deepEqual(verdict, refusedFor.defect, what);
  }
});

test('authorize: a permission counts by the marks of its own name alone [SR-P2-050, FR-P2-061]', () => {
  const permissions = [
    { name: 'sample.note.add', mark: 'firm' },
    { name: 'sample.note.read', mark: 'own' },
  ];
  assert.deepEqual(as({ permissions }), refusedFor.scope);
  // The first of `anyOf` is not held; the second is, and its mark decides.
  assert.deepEqual(as({ permissions }, anyOf), refusedFor.scope);
  assert.deepEqual(as({ permissions: marked('assigned') }, anyOf), allowed);
  const first = [{ name: 'sample.note.edit', mark: 'assigned' }];
  assert.deepEqual(as({ permissions: first }, anyOf), allowed);
  // Of two that are held, the one that covers is enough, in either order.
  const both = [
    { name: 'sample.note.edit', mark: 'own' },
    { name: 'sample.note.read', mark: 'firm' },
  ];
  assert.deepEqual(as({ permissions: both }, anyOf), allowed);
  assert.deepEqual(as({ permissions: both.toReversed() }, anyOf), allowed);
});

test('authorize: for one of several permissions the marks of those held are united, and what they unite is all that is said [SR-P2-050, FR-P2-061]', () => {
  // It is the rule: whoever holds one of them for the firm passes for the firm, also when the
  // other is held for assigned practices alone. Which of the two a record needs is asked where
  // the record is, of the scope, and not here.
  const permissions = [
    { name: 'sample.note.edit', mark: 'assigned' },
    { name: 'sample.note.read', mark: 'firm' },
  ];
  const elsewhere = { practices: ['practice-3'] };
  for (const held of [permissions, permissions.toReversed()]) {
    assert.deepEqual(as({ permissions: held }, { ...anyOf, target: { firm: true } }), allowed);
    assert.deepEqual(as({ permissions: held }, { ...anyOf, target: elsewhere }), allowed);
  }
  // A mark of a permission that the operation does not ask for is not among them.
  for (const target of [{ firm: true }, elsewhere]) {
    const other = [
      { name: 'sample.note.edit', mark: 'assigned' },
      { name: 'sample.note.add', mark: 'firm' },
    ];
    assert.deepEqual(as({ permissions: other }, { ...anyOf, target }), refusedFor.scope);
    // Two that are held for assigned practices do not make the firm together.
    const both = permissions.map(({ name }) => ({ name, mark: 'assigned' }));
    assert.deepEqual(as({ permissions: both }, { ...anyOf, target }), refusedFor.scope);
  }
});

test('authorize: a target outside the scope is answered as one that does not exist [SR-P2-030]', () => {
  const outside = on({ target: { practices: ['practice-3'] } });
  const nowhere = on({ target: { practices: ['no such practice'] } });
  assert.deepEqual(outside, refusedFor.scope);
  assert.deepEqual(nowhere, outside);
  // Beside one that is assigned, in either place, and with a record of it named.
  assert.deepEqual(on({ target: { practices: ['practice-1', 'practice-3'] } }), outside);
  assert.deepEqual(on({ target: { practices: ['practice-3', 'practice-1'] } }), outside);
  const records = [{ type: 'note', id: 'note-1' }];
  assert.deepEqual(on({ target: { practices: ['practice-3'], records } }), outside);
  assert.deepEqual(on({ target: { practices: ['practice-1'], records } }), allowed);

  // What names nothing is nowhere, whoever asks.
  for (const target of [{}, { practices: [] }, { practices: [], records }]) {
    for (const person of [subject, { ...subject, permissions: marked('firm') }]) {
      assert.deepEqual(on({ target, subject: person }), refusedFor.scope);
    }
    assert.deepEqual(as({ everyPractice: true }, { target }), refusedFor.scope);
    assert.deepEqual(on({ ...forNone, target }), refusedFor.scope);
  }
});

test('authorize: the mark of the permission decides which practices it reaches [FR-P2-061]', () => {
  const firm = { firm: true };
  const other = { practices: ['practice-3'] };
  const under = (marks: string[], target: object, change: Partial<Subject> = {}): Verdict =>
    as({ ...change, permissions: marked(...marks) }, { target });

  assert.deepEqual(under(['firm'], firm), allowed);
  assert.deepEqual(under(['firm'], other), allowed);
  assert.deepEqual(on({ ...forNone, target: firm }), allowed);
  assert.deepEqual(on({ ...forNone, target: other }), allowed);

  assert.deepEqual(under(['assigned'], { practices: ['practice-2'] }), allowed);
  assert.deepEqual(under(['assigned'], { practices: ['practice-1', 'practice-2'] }), allowed);
  assert.deepEqual(under(['assigned'], { practices: ['practice-1', 'practice-1'] }), allowed);
  assert.deepEqual(under(['assigned'], other), refusedFor.scope);
  assert.deepEqual(under(['assigned'], other, { practices: [] }), refusedFor.scope);
  assert.deepEqual(under(['assigned'], { practices: ['PRACTICE-1'] }), refusedFor.scope);
  assert.deepEqual(under(['assigned'], other, { everyPractice: true, practices: [] }), allowed);

  // Every practice of the firm is not the firm, also when practices stand beside it.
  const beside = { firm: true, practices: ['practice-1'] };
  for (const everyPractice of [false, true]) {
    assert.deepEqual(under(['assigned'], firm, { everyPractice }), refusedFor.scope);
    assert.deepEqual(under(['assigned'], beside, { everyPractice }), refusedFor.scope);
  }

  // One mark that covers is enough, wherever it stands.
  for (const marks of [
    ['assigned', 'firm'],
    ['firm', 'assigned'],
    ['own', 'firm'],
  ]) {
    assert.deepEqual(under(marks, firm), allowed);
  }
  assert.deepEqual(under(['own', 'assigned'], { practices: ['practice-1'] }), allowed);
});

test('authorize: a record beside the firm changes no decision [FR-P2-061, FR-P2-020, LD-220]', () => {
  const assigned = { permissions: marked('assigned') };
  const cases: [what: string, change: Partial<Subject>, verdict: Verdict][] = [
    ['the mark of the firm', { permissions: marked('firm') }, allowed],
    ['of two marks one is the firm’s', { permissions: marked('assigned', 'firm') }, allowed],
    ['assigned to some', assigned, refusedFor.scope],
    ['assigned to all', { ...assigned, everyPractice: true }, refusedFor.scope],
    ['a mark without a meaning', { permissions: marked('own') }, refusedFor.scope],
    ['no permission', { permissions: [] }, refusedFor.permission],
  ];
  for (const [what, change, verdict] of cases) {
    for (const records of [
      undefined,
      [],
      [{ type: 'account', id: 'account-1' }],
      // Not by what the record is either, nor by one that is a practice of the person.
      [
        { type: 'practice', id: 'practice-1' },
        { type: 'part', id: 'part-1' },
      ],
    ]) {
      const target = { firm: true, ...(records && { records }) };
      assert.deepEqual(as(change, { target }), verdict, `${what}: ${JSON.stringify(records)}`);
    }
  }
});

test('authorize: a mark that no module has given a meaning covers nothing [FR-P2-061, SR-P2-050]', () => {
  const marks = [
    'own',
    'team',
    'assigned_listed_kinds',
    'platform',
    'support_grant',
    'emergency_grant',
    'manager_preset',
    'no_such_mark',
    '',
    'FIRM',
    'firm ',
    'Assigned',
  ];
  for (const mark of marks) {
    for (const target of [{ firm: true }, { practices: ['practice-1'] }]) {
      const verdict = as({ everyPractice: true, permissions: marked(mark) }, { target });
      assert.deepEqual(verdict, refusedFor.scope, `the mark "${mark}"`);
    }
  }
  assert.deepEqual(as({ everyPractice: true, permissions: marked(...marks) }), refusedFor.scope);
});

test('authorize: an operation runs only in the states of the firm it names [FR-P2-034]', () => {
  const pairs: string[] = [];
  const passed: string[] = [];
  for (const named of firmStates) {
    const entry = registered({ runsIn: [named] });
    for (const firmState of firmStates) {
      const verdict = as({ firmState }, entry);
      assert.deepEqual(verdict, firmState === named ? allowed : refusedFor.firm_state);
      pairs.push(`${named} ${firmState}`);
      if (verdict.allowed) passed.push(firmState);
    }
  }
  assert.equal(pairs.length, 25);
  assert.deepEqual(passed, [
    'setup',
    'active',
    'suspended_contract',
    'suspended_security',
    'leaving',
  ]);

  const two = registered({ runsIn: ['active', 'leaving'] });
  assert.deepEqual(as({ firmState: 'active' }, two), allowed);
  assert.deepEqual(as({ firmState: 'leaving' }, two), allowed);
  assert.deepEqual(as({ firmState: 'setup' }, two), refusedFor.firm_state);

  // A state the catalogue does not list passes nowhere, also where every state is named.
  const everywhere = registered({ runsIn: [...firmStates] as [FirmState, ...FirmState[]] });
  assert.deepEqual(as({ firmState: 'suspended_security' }, everywhere), allowed);
  for (const firmState of ['closed', 'no_such_state', '', 'Active', 'active ']) {
    assert.deepEqual(as({ firmState }, everywhere), refusedFor.firm_state, `"${firmState}"`);
  }
});

test('authorize: each kind of caller is let in only where the entry names it [FR-P2-020]', () => {
  const pairs: string[] = [];
  const passed: string[] = [];
  for (const named of callers) {
    const entry =
      named === 'agent' ? unchecked({ callers: [named] }) : registered({ callers: [named] });
    for (const caller of callers) {
      const verdict = on({ ...entry, caller });
      assert.deepEqual(verdict, caller === named ? allowed : refusedFor.caller);
      pairs.push(`${named} ${caller}`);
      if (verdict.allowed) passed.push(caller);
    }
  }
  assert.equal(pairs.length, 64);
  assert.deepEqual(passed, [
    'session',
    'portal',
    'support',
    'emergency',
    'job',
    'agent',
    'operator',
    'machine',
  ]);

  const everyone = unchecked({ callers: [...callers] as [Caller, ...Caller[]] });
  assert.deepEqual(on({ ...everyone, caller: 'support' }), allowed);
  for (const caller of ['', 'nobody', 'Session', undefined, null, 1, ['session']]) {
    assert.deepEqual(on({ ...everyone, caller }), refusedFor.caller, String(caller));
  }
});

test('authorize: only the very entry of the catalogue runs [ADR-004]', () => {
  const none = { none: 'public_status' } as const;
  const copies: Record<string, object> = {
    'the entry declared, not registered': { ...noteRead, name: 'sample.other' },
    'the same fields in another object': { ...good.operation },
    'a weaker permission': { ...good.operation, permission: none },
    'the entry as declared under the registered name': noteRead,
    'the entry of another catalogue': registered({}).operation,
    'a proxy of the entry': new Proxy(good.operation, {}),
    'a name every object has': { ...good.operation, name: 'toString' },
    'no name': { ...good.operation, name: undefined },
  };
  // `registered` declares a copy of `noteRead`, so none of these is the object it holds.
  assert.equal(Object.keys(copies).length, 8);
  for (const [what, operation] of Object.entries(copies)) {
    assert.deepEqual(on({ operation }), refusedFor.unknown_operation, what);
  }
  const empty = catalogue([], []);
  assert.deepEqual(on({ registry: empty }), refusedFor.unknown_operation);
});

test('authorize: an entry that asks for a new sign-in asks for it always [ADR-004]', () => {
  for (const freshness of ['recent', 'new'] as const) {
    const entry = registered({ freshness });
    assert.deepEqual(on(entry), refusedFor.freshness);
    const most = { everyPractice: true, permissions: marked('firm', 'assigned') };
    assert.deepEqual(as(most, entry), refusedFor.freshness);
  }
});

test('authorize: the tests run in their order, and the first that fails answers [ADR-004]', () => {
  const entry = registered({ freshness: 'new' });
  // This call fails every test. Each step puts right the one that answered.
  let call: Partial<Record<keyof Call, unknown>> = {
    ...entry,
    operation: { ...entry.operation },
    caller: 'job',
    subject: { ...subject, firmState: 'closed', permissions: [] },
    target: { practices: ['practice-3'] },
  };
  const steps: [keyof typeof refusedFor, Partial<Record<keyof Call, unknown>>][] = [
    ['unknown_operation', { operation: entry.operation }],
    ['caller', { caller: 'session' }],
    ['firm_state', { subject: { ...subject, permissions: [] } }],
    ['permission', { subject }],
    ['scope', { target: { practices: ['practice-1'] } }],
    ['freshness', registered({})],
  ];
  assert.equal(steps.length, 6);
  for (const [reason, right] of steps) {
    assert.deepEqual(on(call), refusedFor[reason]);
    call = { ...call, ...right };
  }
  assert.deepEqual(on(call), allowed);

  // What cannot be read stops the check before the first test.
  assert.deepEqual(
    on({ operation: { ...entry.operation }, caller: 'job', target: null }),
    refusedFor.defect,
  );
});

test('authorize: a value of the wrong form refuses [SR-P2-050]', () => {
  const hole: unknown[] = ['practice-1'];
  hole[2] = 'practice-2';
  const held = { name: 'sample.note.read', mark: 'firm' };
  const heldWithHole: unknown[] = [held];
  heldWithHole[2] = held;

  const wrongSubjects: Partial<Record<keyof Subject, unknown>>[] = [
    { firmId: undefined },
    { firmId: 1 },
    { firmState: undefined },
    { firmState: ['active'] },
    { everyPractice: undefined },
    { everyPractice: 'true' },
    { everyPractice: 1 },
    { practices: undefined },
    { practices: null },
    { practices: 'practice-1' },
    { practices: new Set(['practice-1']) },
    { practices: { 0: 'practice-1', length: 1 } },
    { practices: hole },
    { practices: ['practice-1', 1] },
    { practices: ['practice-1', ['practice-2']] },
    { permissions: undefined },
    { permissions: held },
    { permissions: { 0: held, length: 1 } },
    { permissions: heldWithHole },
    { permissions: [held, null] },
    { permissions: [held, 'sample.note.read'] },
    { permissions: [held, { name: 'sample.note.read' }] },
    { permissions: [held, { mark: 'firm' }] },
    { permissions: [{ ...held, name: ['sample.note.read'] }] },
    { permissions: [{ ...held, mark: ['firm'] }] },
  ];
  assert.equal(wrongSubjects.length, 25);
  for (const [index, change] of wrongSubjects.entries()) {
    // Also where nothing asks for the field: no permission is needed, the firm is named.
    assert.deepEqual(as(change), refusedFor.defect, `subject ${String(index)}`);
    assert.deepEqual(as(change, forNone), refusedFor.defect, `subject ${String(index)}`);
  }

  const practices = ['practice-1'];
  const wrongTargets: unknown[] = [
    undefined,
    null,
    'practice-1',
    1,
    true,
    { firm: false },
    { firm: 'true', practices },
    { firm: 1 },
    { firm: null, practices },
    { practices: null },
    { practices: 'practice-1' },
    { practices: hole },
    { practices: ['practice-1', undefined] },
    { firm: true, practices: [1] },
    { firm: true, records: 'note-1' },
    { firm: true, records: [{ type: 'note' }] },
    { practices, records: 'note-1' },
    { practices, records: [null] },
    { practices, records: [{ type: 'note' }] },
    { practices, records: [{ type: 1, id: 'note-1' }] },
  ];
  assert.equal(wrongTargets.length, 20);
  for (const [index, target] of wrongTargets.entries()) {
    assert.deepEqual(on({ target }), refusedFor.defect, `target ${String(index)}`);
    const most = as({ everyPractice: true, permissions: marked('firm') }, { target });
    assert.deepEqual(most, refusedFor.defect, `target ${String(index)}`);
  }

  for (const value of [undefined, null, 'firm-1', 1]) {
    assert.deepEqual(on({ subject: value }), refusedFor.defect);
  }
});

/** The value with every field computed. `reads` says how often each was asked for. */
function counted(value: object, reads: Map<string, number>, at = ''): object {
  const wrapped = Array.isArray(value) ? [] : {};
  for (const [key, held] of Object.entries(value) as [string, unknown][]) {
    const path = `${at}${key}`;
    const inner =
      typeof held === 'object' && held !== null ? counted(held, reads, `${path}.`) : held;
    Object.defineProperty(wrapped, key, {
      enumerable: true,
      get: () => {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return inner;
      },
    });
  }
  return wrapped;
}

test('authorize: each field of the person and of the target is read once [SR-P2-050]', () => {
  const reads = new Map<string, number>();
  const target = { practices: ['practice-1', 'practice-2'], records: [{ type: 'note', id: 'n' }] };
  const permissions = [...marked('own', 'assigned'), { name: 'sample.note.add', mark: 'firm' }];
  const verdict = on({
    subject: counted({ ...subject, permissions }, reads, 'subject.'),
    target: counted(target, reads, 'target.'),
  });
  assert.deepEqual(verdict, allowed);
  // Subject: 5 fields, 2 practices, 3 permissions of 2 fields. Target: 2, 2, 1 of 2 fields.
  assert.equal(reads.size, 23);
  assert.deepEqual(
    [...reads].filter(([, times]) => times !== 1),
    [],
  );

  // A list is as long as it said the first time.
  let lengths = 0;
  const growing = new Proxy(['practice-1'], {
    get: (list, key) => (key === 'length' ? (lengths += 1) : (Reflect.get(list, key) as unknown)),
  });
  assert.deepEqual(as({ practices: growing }), allowed);
  assert.equal(lengths, 1);

  // A field that would allow when read again decides by its first answer.
  const turning = (field: keyof Subject, ...given: unknown[]): object =>
    Object.defineProperty({ ...subject }, field, { get: () => given.shift() });
  const practices = turning('practices', [], ['practice-1'], ['practice-1']);
  assert.deepEqual(on({ subject: practices }), refusedFor.scope);
  const held = turning('permissions', [], marked('firm'), marked('firm'));
  assert.deepEqual(on({ subject: held }), refusedFor.permission);
  const states = turning('firmState', 'closed', 'active', 'active');
  assert.deepEqual(on({ subject: states }), refusedFor.firm_state);
  const every = turning('everyPractice', false, true, true);
  assert.deepEqual(on({ subject: every, target: { practices: ['practice-3'] } }), refusedFor.scope);

  // The whole call as well: the entry that was checked is the entry that is judged.
  let asked = 0;
  const { operation, ...rest } = good;
  const weaker = { ...operation, permission: { none: 'public_status' }, callers: ['job'] };
  const call = Object.defineProperty({ ...rest }, 'operation', {
    get: () => ((asked += 1) === 1 ? operation : weaker),
  });
  assert.deepEqual(authorize(call as Call), allowed);
  assert.equal(asked, 1);
});

test('authorize: long lists are answered fast [FR-P2-061]', () => {
  const names = (length: number, from = 0): string[] =>
    Array.from({ length }, (_, index) => `practice-${String(from + index)}`);
  const practices = names(10_000);
  assert.deepEqual(as({ practices }, { target: { practices: names(1000) } }), allowed);
  assert.deepEqual(as({ practices }, { target: { practices: names(1000, 9000) } }), allowed);
  assert.deepEqual(
    as({ practices }, { target: { practices: names(1000, 9001) } }),
    refusedFor.scope,
  );

  // A search in the list for each name would take many seconds here; a set takes milliseconds.
  const many = names(30_000);
  const start = performance.now();
  assert.deepEqual(as({ practices: many }, { target: { practices: names(30_000) } }), allowed);
  assert.ok(performance.now() - start < 3000);
});

test('authorize: the verdict and the reasons are fixed [ADR-004]', () => {
  assert.deepEqual(Object.keys(exported).sort(), ['authorize', 'reasons']);
  assert.deepEqual(reasons, [
    'unknown_operation',
    'caller',
    'firm_state',
    'permission',
    'scope',
    'freshness',
    'defect',
  ]);
  assert.ok(Object.isFrozen(reasons));

  const target: Target = { practices: ['practice-3'] };
  for (const verdict of [on({}), on({ target }), on({ target: null })]) {
    assert.ok(Object.isFrozen(verdict));
  }
  assert.deepEqual(Object.keys(on({})), ['allowed']);
  assert.deepEqual(Object.keys(on({ target })), ['allowed', 'answer', 'reason']);

  // Nothing given is changed, and the same call has the same answer.
  const given = structuredClone(subject);
  assert.deepEqual(on({}), on({}));
  assert.deepEqual(subject, given);
});

test('authorize: a field that is only inherited is no field [SR-P2-050]', () => {
  /** Runs the check while every object answers to a name it was never given. */
  const polluted = (name: string | number, value: unknown, call: unknown): Verdict => {
    Object.defineProperty(Object.prototype, name, { value, configurable: true, writable: true });
    try {
      return authorize(call as Call);
    } finally {
      Reflect.deleteProperty(Object.prototype, name);
    }
  };
  const nobody = { ...subject, permissions: [] };
  const either = registered({ permission: { anyOf: ['sample.note.read', 'sample.note.work'] } });
  const whole = { ...subject, permissions: [{ name: 'sample.note.read', mark: 'firm' }] };
  const without = (field: keyof Subject): object =>
    Object.fromEntries(Object.entries(subject).filter(([key]) => key !== field));

  // An entry that asks for one of two permissions asks for it still.
  assert.equal(
    polluted('none', 'own_session', { ...good, ...either, subject: nobody }).allowed,
    false,
  );
  assert.equal(polluted('anyOf', ['x'], { ...good, subject: nobody }).allowed, false);
  // A target that names nothing names nothing.
  assert.equal(polluted('firm', true, { ...good, subject: whole, target: {} }).allowed, false);
  assert.equal(
    polluted('firm', true, { ...good, subject: whole, target: { practices: [] } }).allowed,
    false,
  );
  assert.equal(polluted('practices', ['practice-1'], { ...good, target: {} }).allowed, false);
  // A person without a field has no such field.
  assert.equal(
    polluted('everyPractice', true, {
      ...good,
      subject: without('everyPractice'),
      target: { practices: ['practice-3'] },
    }).allowed,
    false,
  );
  assert.equal(
    polluted('permissions', [{ name: 'sample.note.read', mark: 'firm' }], {
      ...good,
      subject: without('permissions'),
    }).allowed,
    false,
  );
  assert.equal(
    polluted('mark', 'firm', {
      ...good,
      subject: { ...subject, permissions: [{ name: 'sample.note.read' }] },
      target: { firm: true },
    }).allowed,
    false,
  );
  // A hole in a list is no item.
  const holed: string[] = [];
  holed.length = 1;
  assert.equal(polluted(0, 'practice-1', { ...good, target: { practices: holed } }).allowed, false);
  // And the good call is still good under each of these.
  assert.deepEqual(polluted('firm', true, good), { allowed: true });
  assert.deepEqual(polluted('none', 'x', good), { allowed: true });
});
