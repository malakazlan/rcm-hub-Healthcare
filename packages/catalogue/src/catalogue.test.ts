import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import * as exported from './index.ts';
import {
  callers,
  catalogue,
  defineOperation,
  firmStates,
  noAuditReasons,
  noPermissionReasons,
  type Caller,
  type FirmState,
  type Operation,
} from './index.ts';
import { noteAdd, noteRead, noteSweep, problemsOf, wrongWith } from './test-support/samples.ts';

const code = 'write it as area.verb, in small letters, digits and underscores';
const callerList = 'session, portal, support, emergency, job, agent, operator, machine';
const stateList = 'setup, active, suspended_contract, suspended_security, leaving';

const noteStatus = defineOperation({
  ...noteRead,
  name: 'sample.status',
  permission: { none: 'public_status' },
  audit: { none: 'public_status' },
});

/** What is wrong with one entry on its own, after a change. */
function alone(entry: object, change: object): string[] {
  return problemsOf({ ...entry, name: 'sample.one', ...change }).map((problem) =>
    problem.replace(/^sample\.one: /, ''),
  );
}

/** Every field of an entry whose type lets it be left out: there is none. */
type MayBeLeftOut = {
  [Field in keyof Operation]-?: Omit<Operation, Field> extends Operation ? Field : never;
}[keyof Operation];

test('catalogue: an entry names its permission, or a reviewed reason for none [FR-P2-020]', () => {
  assert.deepEqual(wrongWith({ permission: 'sample.note.add' }), []);
  assert.deepEqual(wrongWith({ permission: { anyOf: ['a.b', 'a.c', 'a.d'] } }), []);

  for (const permission of ['', 'sample', 'Sample.add', 'sample.', 'sample add', 'sample.a-b']) {
    assert.deepEqual(wrongWith({ permission }), [
      `its permission ${JSON.stringify(permission)} is not a code; ${code}`,
    ]);
  }
  assert.deepEqual(wrongWith({ permission: { anyOf: ['a.b', 'B', 1] } }), [
    `its permission "B" is not a code; ${code}`,
    `its permission a value of the type number is not a code; ${code}`,
  ]);
  const two = 'its permission anyOf names fewer than two codes; name two or more, or write the one';
  assert.deepEqual(wrongWith({ permission: { anyOf: ['a.b'] } }), [two]);
  assert.deepEqual(wrongWith({ permission: { anyOf: [] } }), [two]);
  assert.deepEqual(wrongWith({ permission: { anyOf: ['a.b', 'a.c', 'a.b', 'a.b'] } }), [
    'its permission anyOf repeats "a.b"; name it once',
  ]);
  const form =
    'its permission is not of a known form; write a code, { anyOf: [code, code] } or { none: reason }';
  for (const permission of [
    null,
    7,
    ['a.b', 'a.c'],
    {},
    { anyOf: 'a.b' },
    { anyOf: ['a.b', 'a.c'], none: 'own_session' },
    { none: 'own_session', because: 'text' },
    { allOf: ['a.b', 'a.c'] },
  ]) {
    assert.deepEqual(wrongWith({ permission }), [form], JSON.stringify(permission));
  }

  const own = { permission: { none: 'own_session' } };
  const isPublic = { permission: { none: 'public_status' } };
  for (const entry of [noteRead, noteAdd, noteSweep]) assert.deepEqual(alone(entry, own), []);
  assert.deepEqual(alone(noteRead, isPublic), []);
  for (const entry of [noteAdd, noteSweep]) {
    assert.deepEqual(alone(entry, isPublic), [
      'only a read asks for no permission with this reason; name its permission',
    ]);
  }
  for (const none of ['because', 'toString', '', undefined, 1]) {
    assert.deepEqual(wrongWith({ permission: { none } }), [
      'its reason for no permission is not on the list; write one of own_session, public_status, or name its permission',
    ]);
  }
});

test('catalogue: a change names its audit action [FR-P3-001]', () => {
  assert.deepEqual(wrongWith({ audit: { action: 'sample.note_added' } }), []);
  assert.deepEqual(wrongWith({ audit: { action: `a${'b'.repeat(62)}` } }), []);
  assert.deepEqual(alone(noteRead, { audit: { action: 'sample.note_viewed' } }), []);
  assert.deepEqual(alone(noteRead, { audit: { none: 'own_session_read' } }), []);
  assert.deepEqual(alone(noteRead, { audit: { none: 'public_status' } }), []);

  for (const entry of [noteAdd, noteSweep]) {
    for (const none of ['own_session_read', 'public_status', 'because']) {
      assert.deepEqual(alone(entry, { audit: { none } }), [
        'only a read leaves no audit event; write audit: { action: ... }',
      ]);
    }
  }
  for (const none of ['own_session', 'because', 'toString', undefined]) {
    assert.deepEqual(alone(noteRead, { audit: { none } }), [
      'its reason for no audit event is not on the list; write one of own_session_read, public_status, or name its action',
    ]);
  }
  for (const action of ['', 'Sample.added', '1a', '.a', 'a-b', 'a b', `a${'b'.repeat(63)}`, 1]) {
    assert.deepEqual(wrongWith({ audit: { action } }), [
      'its audit action is not a code; write small letters, digits, dots and underscores, at most 63',
    ]);
  }
  for (const audit of [
    'sample.note_added',
    null,
    {},
    { action: 'sample.note_added', none: 'public_status' },
  ]) {
    assert.deepEqual(wrongWith({ audit }), [
      'its audit is not of a known form; write { action: code }, or for a read { none: reason }',
    ]);
  }
});

test('catalogue: an entry with a field left out is refused, by type and by check [ADR-006]', () => {
  const noFieldMayBeLeftOut: [MayBeLeftOut] extends [never] ? true : false = true;
  assert.ok(noFieldMayBeLeftOut);

  const leftOut = (field: string): object =>
    Object.fromEntries(Object.entries(noteAdd).filter(([key]) => key !== field));
  const fields = Object.keys(noteAdd);
  assert.deepEqual(fields.sort(), [
    ...['access', 'activity', 'agent', 'agentText', 'audit', 'callers', 'context', 'freshness'],
    ...['handler', 'idempotency', 'input', 'inverse', 'kind', 'limit', 'locks', 'name'],
    ...['output', 'permission', 'ports', 'proof', 'runsIn', 'secondPerson', 'tableUses', 'target'],
  ]);
  for (const entry of [noteRead, noteAdd, noteSweep]) {
    for (const field of fields) {
      const label = field === 'name' ? 'entry 1' : entry.name;
      const expected = [`${label}: ${field} is left out; write it, also when it is none`];
      const rest = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== field));
      assert.deepEqual(problemsOf(rest), expected);
      assert.deepEqual(problemsOf({ ...entry, [field]: undefined }), expected);
    }
  }

  // What an entry only inherits is not written in it, and would not be held with it.
  assert.equal(problemsOf(Object.create(noteAdd)).length, fields.length);

  for (const field of ['permision', 'approval', 'secondperson', 'toString']) {
    assert.deepEqual(wrongWith({ [field]: 'none' }), [
      `${field} is not a field of an entry; take it out, or correct its name`,
    ]);
  }

  // Each line below has to be refused by the type check: if it were not, that would fail.
  // @ts-expect-error The permission is left out.
  const noPermission: Operation = leftOut('permission') as Omit<Operation, 'permission'>;
  // @ts-expect-error The audit action is left out.
  const noAudit: Operation = leftOut('audit') as Omit<Operation, 'audit'>;
  // @ts-expect-error The states of the firm are left out.
  const noStates: Operation = leftOut('runsIn') as Omit<Operation, 'runsIn'>;
  // @ts-expect-error A field of a later module is left out.
  const noProof: Operation = leftOut('proof') as Omit<Operation, 'proof'>;
  assert.equal(problemsOf(noPermission, noAudit, noStates, noProof).length, 4 + 3);
  // @ts-expect-error A field that no entry has.
  assert.equal(problemsOf(defineOperation({ ...noteAdd, approval: 'none' })).length, 1);
});

test('catalogue: an entry says in which states of the firm it runs [FR-P2-034]', () => {
  assert.deepEqual([...firmStates].join(', '), stateList);
  for (const state of firmStates) assert.deepEqual(alone(noteRead, { runsIn: [state] }), []);
  assert.deepEqual(alone(noteRead, { runsIn: [...firmStates] }), []);

  // @ts-expect-error Nothing runs for a closed firm.
  const closed: FirmState = 'closed';
  assert.deepEqual(wrongWith({ runsIn: ['active', closed] }), [
    `its runsIn names "closed", which is not on the list; write only ${stateList}`,
  ]);
  assert.deepEqual(wrongWith({ runsIn: [] }), [
    `its runsIn is empty; name at least one of ${stateList}`,
  ]);
  assert.deepEqual(wrongWith({ runsIn: 'active' }), [
    `its runsIn is not a list; name at least one of ${stateList}`,
  ]);
  assert.deepEqual(wrongWith({ runsIn: ['active', 'setup', 'active'] }), [
    'its runsIn repeats "active"; name it once',
  ]);

  const leaving = { runsIn: ['active', 'leaving'] };
  assert.deepEqual(wrongWith(leaving), [
    'a change does not run for a firm that is leaving; take leaving out of runsIn',
  ]);
  assert.deepEqual(wrongWith({ ...leaving, permission: { none: 'own_session' } }), []);
  assert.equal(wrongWith({ ...leaving, permission: { none: 'public_status' } }).length, 2);
  assert.deepEqual(alone(noteRead, leaving), []);
  assert.deepEqual(alone(noteSweep, leaving), []);
});

test('catalogue: an entry says who may call it, from the list', () => {
  assert.equal([...callers].join(', '), callerList);
  for (const caller of callers.filter((one) => one !== 'agent')) {
    assert.deepEqual(wrongWith({ callers: [caller] }), []);
  }
  // @ts-expect-error A kind of caller that does not exist.
  const robot: Caller = 'robot';
  assert.deepEqual(wrongWith({ callers: [robot, 1] }), [
    `its callers names "robot", which is not on the list; write only ${callerList}`,
    `its callers names a value of the type number, which is not on the list; write only ${callerList}`,
  ]);
  assert.deepEqual(wrongWith({ callers: [] }), [
    `its callers is empty; name at least one of ${callerList}`,
  ]);
  assert.deepEqual(wrongWith({ callers: { session: true } }), [
    `its callers is not a list; name at least one of ${callerList}`,
  ]);
  assert.deepEqual(wrongWith({ callers: ['session', 'session'] }), [
    'its callers repeats "session"; name it once',
  ]);
});

test('catalogue: a change has a key, a read has none, and each key has its caller', () => {
  const kinds = 'its kind is not on the list; write one of read, change, system';
  for (const kind of ['write', 'toString', '', null]) {
    assert.deepEqual(wrongWith({ kind }), [kinds]);
  }
  for (const idempotency of ['key', '', null]) {
    assert.deepEqual(wrongWith({ idempotency }), [
      'its idempotency is not on the list; write one of client_key, execution_key, step_key, none',
    ]);
  }
  for (const entry of [noteAdd, noteSweep]) {
    assert.deepEqual(alone(entry, { idempotency: 'none' }), [
      'it changes something and has no key against a second run; write client_key, execution_key or step_key',
    ]);
  }
  for (const idempotency of ['client_key', 'execution_key', 'step_key']) {
    assert.deepEqual(alone(noteRead, { idempotency }), [
      'a read has no key against a second run; write idempotency none',
    ]);
  }
  assert.deepEqual(wrongWith({ idempotency: 'step_key' }), [
    'step_key is the key of the caller job; name job among its callers, or write another key',
  ]);
  assert.deepEqual(wrongWith({ idempotency: 'step_key', callers: ['session', 'job'] }), []);
  assert.deepEqual(wrongWith({ idempotency: 'execution_key' }), [
    'execution_key is the key of the caller agent; name agent among its callers, or write another key',
  ]);
  assert.deepEqual(wrongWith({ idempotency: 'execution_key', callers: ['agent'] }), [
    'the caller agent is enforced from milestone 4; until then leave it out of callers',
  ]);
});

test('catalogue: a fresh sign-in is asked only of a caller who can give one [FR-P2-020]', () => {
  for (const freshness of ['recent', 'new']) {
    assert.deepEqual(wrongWith({ freshness, callers: ['session', 'operator'] }), []);
    for (const caller of ['job', 'machine']) {
      assert.deepEqual(wrongWith({ freshness, callers: ['session', caller] }), [
        `the caller ${caller} never signs in; write freshness none, or take ${caller} out of callers`,
      ]);
    }
    assert.deepEqual(wrongWith({ freshness, callers: ['agent'] }), [
      'the caller agent is enforced from milestone 4; until then leave it out of callers',
      'the caller agent never signs in; write freshness none, or take agent out of callers',
    ]);
  }
  assert.deepEqual(wrongWith({ callers: ['job', 'machine'] }), []);
  assert.deepEqual(wrongWith({ freshness: 'old' }), [
    'its freshness is not on the list; write one of none, recent, new',
  ]);
});

test('catalogue: target and handler are functions, activity is yes or no', () => {
  for (const field of ['target', 'handler']) {
    for (const value of [null, 'text', { firm: true }]) {
      assert.deepEqual(wrongWith({ [field]: value }), [
        `its ${field} is not a function; write one`,
      ]);
    }
  }
  assert.deepEqual(wrongWith({ activity: false }), []);
  for (const activity of ['yes', 0, null]) {
    assert.deepEqual(wrongWith({ activity }), [
      'its activity is not a yes or no; write true or false',
    ]);
  }
  const never = (): never => assert.fail('The catalogue calls no function of an entry.');
  assert.deepEqual(wrongWith({ target: never, handler: never }), []);
});

test('catalogue: what a later module enforces is declared as none until it does [ADR-006]', () => {
  const later: [string, string, string, unknown[]][] = [
    ['proof', 'module 15', "'none'", ['recent', 'new', false]],
    ['secondPerson', 'module 16', "'none'", ['change_request', null]],
    ['locks', 'the lock tracer of record 055', '[]', [['claim'], 'none', {}]],
    ['tableUses', 'the table budget of record 002', "'unbounded'", [12, 'none']],
    ['access', 'the access functions of record 003', '[]', [['platform.open'], 'none']],
    ['ports', 'the ports of record 047', '[]', [['files'], 'none']],
    ['agentText', 'milestone 4', '[]', [[{ field: 'text' }], 'none']],
    ['inverse', 'milestone 4', "'none'", ['sample.note_remove', []]],
    ['agent', 'milestone 4', "'never'", ['tool', 'none']],
    ['limit', 'module 22', "'none'", ['calls', 5]],
  ];
  for (const [field, from, value, others] of later) {
    for (const other of others) {
      assert.deepEqual(wrongWith({ [field]: other }), [
        `its ${field} holds a rule that nobody enforces yet; enforced from ${from}: until then write ${value}`,
      ]);
    }
  }
  // @ts-expect-error The agent calls nothing before its milestone.
  const agent: Operation['agent'] = 'tool';
  // @ts-expect-error No lock is enforced from an entry yet.
  const locks: Operation['locks'] = ['claim'];
  assert.equal(wrongWith({ agent, locks }).length, 2);
});

test('catalogue: every problem of every entry is told, sorted, and a wrong one gives no registry', () => {
  assert.deepEqual(
    problemsOf(
      { ...noteSweep, idempotency: 'none', activity: 1, callers: [] },
      noteRead,
      { ...noteAdd, permission: 'x', audit: { none: 'public_status' }, extra: 1 },
      null,
      'sample.text',
      [noteAdd],
    ),
    [
      'entry 4: it is not an entry; declare it with defineOperation',
      'entry 5: it is not an entry; declare it with defineOperation',
      'entry 6: it is not an entry; declare it with defineOperation',
      'sample.note_add: extra is not a field of an entry; take it out, or correct its name',
      `sample.note_add: its permission "x" is not a code; ${code}`,
      'sample.note_add: only a read leaves no audit event; write audit: { action: ... }',
      'sample.note_sweep: it changes something and has no key against a second run; write client_key, execution_key or step_key',
      'sample.note_sweep: its activity is not a yes or no; write true or false',
      `sample.note_sweep: its callers is empty; name at least one of ${callerList}`,
    ],
  );
  const empty = problemsOf({});
  assert.equal(empty.length, 24);
});

test('catalogue: a registry finds each entry by its name, and nothing else', () => {
  const nothing = catalogue([]);
  assert.ok(nothing.ok);
  assert.deepEqual(Object.keys(nothing.operations), []);
  assert.equal(nothing.find('sample.note_add'), undefined);

  const entries = [noteRead, noteAdd, noteSweep, noteStatus];
  const registry = catalogue(entries);
  assert.ok(registry.ok);
  assert.deepEqual(Object.values(registry.operations), entries);
  for (const entry of entries) {
    assert.equal(registry.find(entry.name), entry);
    assert.equal(registry.operations[entry.name], entry);
  }
  for (const name of ['sample.other', 'toString', '__proto__', 'constructor', '']) {
    assert.equal(registry.find(name), undefined, name);
  }
  assert.throws(() => Object.assign(registry.operations, { 'sample.other': {} }), TypeError);
  assert.throws(() => Object.assign(registry, { find: () => noteAdd }), TypeError);
});

test('catalogue: an entry does not change after it was declared, nor after it was registered', () => {
  const plain = {
    ...noteAdd,
    callers: ['session'],
    runsIn: ['active'],
    permission: { anyOf: ['a.b', 'a.c'] },
    audit: { action: 'sample.note_added' },
    locks: [],
    access: [],
    ports: [],
    agentText: [],
  };
  const isLocked = (entry: typeof plain): void => {
    assert.throws(() => Object.assign(entry, { permission: 'a.b' }), TypeError);
    assert.throws(() => Object.assign(entry, { another: 1 }), TypeError);
    assert.throws(() => Object.assign(entry.audit, { action: 'other' }), TypeError);
    assert.throws(() => Object.assign(entry.permission, { none: 'own_session' }), TypeError);
    for (const list of [
      ...[entry.callers, entry.runsIn, entry.permission.anyOf],
      ...[entry.locks, entry.access, entry.ports, entry.agentText],
    ]) {
      assert.throws(() => list.push('job'), TypeError);
    }
  };

  // An entry made without defineOperation is checked the same, and held from then on.
  assert.deepEqual(problemsOf({ ...plain, callers: [] }).length, 1);
  plain.callers.push('operator');
  const registry = catalogue([plain]);
  assert.ok(registry.ok);
  assert.equal(registry.find('sample.note_add'), plain);
  isLocked(plain);

  const declared = {
    ...plain,
    callers: ['session'] as ['session'],
    runsIn: ['active'] as ['active'],
    permission: { anyOf: ['a.b', 'a.c'] as [string, string] },
    audit: { action: 'sample.note_added' },
    locks: [] as [],
    access: [] as [],
    ports: [] as [],
    agentText: [] as [],
  };
  assert.equal(defineOperation(declared), declared);
  isLocked(declared);
  // Its schemas still read: Zod works out parts of a schema when it is first used.
  assert.deepEqual(z.parse(declared.input, { practice_id: 'p', text: 't' }), {
    practice_id: 'p',
    text: 't',
  });
});

test('structure: the package exports the catalogue, the names and the closed lists [ADR-006]', () => {
  assert.deepEqual(Object.keys(exported).sort(), [
    'callers',
    'catalogue',
    'defineOperation',
    'firmStates',
    'noAuditReasons',
    'noPermissionReasons',
    'operationName',
    'toolName',
  ]);
  assert.deepEqual(Object.keys(noPermissionReasons), ['own_session', 'public_status']);
  assert.deepEqual(Object.keys(noAuditReasons), ['own_session_read', 'public_status']);
  for (const sentence of Object.values({ ...noPermissionReasons, ...noAuditReasons })) {
    assert.match(sentence, /^[A-Z].{20,}\.$/);
  }
  for (const list of [callers, firmStates, noPermissionReasons, noAuditReasons]) {
    assert.ok(Object.isFrozen(list));
  }
});
