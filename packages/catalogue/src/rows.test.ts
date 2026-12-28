import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { catalogue, rows, type Action, type Operation, type Registry } from './index.ts';
import { noteAdd, noteRead, noteSweep, problemsIn } from './test-support/samples.ts';

const viewed: Action = { code: 'sample.note_viewed', class: 'view', detailKeys: [] };
const added: Action = {
  code: 'sample.note_added',
  class: 'change',
  detailKeys: ['replay', 'count', 'a'],
};
const swept: Action = { code: 'sample.notes_swept', class: 'other', detailKeys: [] };
const gone: Action = { code: 'sample.gone', class: 'export', detailKeys: ['of'], retired: true };
const byFunction: Action = {
  code: 'other.change',
  class: 'change',
  detailKeys: [],
  retired: false,
  writtenBy: 'function',
};
const status = {
  ...noteRead,
  name: 'a.status',
  permission: { none: 'public_status' },
  audit: { none: 'public_status' },
};
// The codes stand in the order written, which is not that of the alphabet.
const addedByAny = {
  ...noteAdd,
  permission: { anyOf: ['sample.note.manage', 'sample.note.add', 'sample.a'] },
};

const registryOf = (entries: unknown[], actions: unknown[]): Registry => {
  const registry = catalogue(entries, actions);
  assert.ok(registry.ok);
  return registry;
};

/** Every value inside a value, itself first, with what is hidden or inherited in it. */
function everythingIn(value: unknown): unknown[] {
  if (typeof value !== 'object' || value === null) return [value];
  assert.ok([Object.prototype, Array.prototype].includes(Object.getPrototypeOf(value) as object));
  return [
    value,
    ...Reflect.ownKeys(value).flatMap((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      assert.ok(typeof key === 'string' && field && 'value' in field);
      return [key, ...everythingIn(field.value)];
    }),
  ];
}

test('catalogue: the rows for the database are derived from the list, and from nothing else [ADR-006]', () => {
  const entries = [noteSweep, addedByAny, status, noteRead];
  const actions = [swept, gone, added, byFunction, viewed];
  const asksNone = { proof: 'none', secondPerson: 'none' };
  const expected = {
    operations: [
      { name: 'a.status', permissions: [], agentToolKind: null, ...asksNone },
      {
        name: 'sample.note_add',
        permissions: ['sample.note.manage', 'sample.note.add', 'sample.a'],
        agentToolKind: null,
        ...asksNone,
      },
      {
        name: 'sample.note_read',
        permissions: ['sample.note.read'],
        agentToolKind: null,
        ...asksNone,
      },
      {
        name: 'sample.note_sweep',
        permissions: ['sample.note.sweep'],
        agentToolKind: null,
        ...asksNone,
      },
    ],
    actions: [
      { code: 'other.change', class: 'change', detailKeys: [], retired: false },
      { code: 'sample.gone', class: 'export', detailKeys: ['of'], retired: true },
      {
        code: 'sample.note_added',
        class: 'change',
        detailKeys: ['replay', 'count', 'a'],
        retired: false,
      },
      { code: 'sample.note_viewed', class: 'view', detailKeys: [], retired: false },
      { code: 'sample.notes_swept', class: 'other', detailKeys: [], retired: false },
    ],
  };
  const registry = registryOf(entries, actions);
  const made = rows(registry);
  assert.deepEqual(made, expected);
  assert.deepEqual(rows(registryOf(entries.toReversed(), actions.toReversed())), expected);
  assert.deepEqual(
    rows(
      registryOf(
        [status, noteRead, noteSweep, addedByAny],
        [viewed, swept, byFunction, added, gone],
      ),
    ),
    expected,
  );
  assert.deepEqual(rows(registryOf([], [])), { operations: [], actions: [] });

  // Plain data: what a copy and a text of it hold is all there is.
  assert.deepEqual(structuredClone(made), made);
  assert.deepEqual(JSON.parse(JSON.stringify(made)), made);

  // It is a new one each time, and who changes it changes nothing here.
  made.operations[1]?.permissions.push('sample.more');
  made.actions[2]?.detailKeys.pop();
  made.actions.pop();
  assert.deepEqual(rows(registry), expected);
});

test('catalogue: no rows but of a registry that the catalogue made [ADR-006]', () => {
  const made = registryOf([noteRead], [viewed]);
  assert.equal(rows(made).operations.length, 1);
  const others: [string, unknown][] = [
    ['one refused for an entry', catalogue([null], [])],
    ['one refused for an action', catalogue([], [null])],
    ['one refused for no list', catalogue([], null as unknown as [])],
    ['one made by hand', { ok: true }],
    ['a whole one made by hand', { ...made }],
    ['one that inherits', Object.create(made)],
    ['a proxy of one', new Proxy(made, {})],
    ['a list', [made]],
    ['nothing', undefined],
    ['null', null],
  ];
  for (const [what, other] of others) {
    assert.throws(
      () => rows(other as Registry),
      { name: 'TypeError', message: 'There are rows only of a registry that `catalogue` made.' },
      what,
    );
  }
  // @ts-expect-error Whether it is refused has to be asked first.
  assert.throws(() => rows(catalogue([null], [])), TypeError);
});

test('catalogue: no handler, schema or text of an entry in the rows or in a problem [ADR-006]', () => {
  const said = 'the text of an entry';
  const made = rows(registryOf([noteRead, noteAdd, noteSweep], [viewed, added, swept]));
  const held = everythingIn(made);
  assert.ok(held.length > 40, String(held.length));
  assert.ok(held.every((one) => typeof one !== 'function' && !(one instanceof z.core.$ZodType)));
  assert.doesNotMatch(JSON.stringify(made), /handler|schema|input|output|agentText|zod/i);

  // An entry with that text in every place that may hold one, refused for each reason.
  const field = z.string().describe(said).default(said);
  const wrong = {
    ...noteAdd,
    context: said,
    input: z.strictObject({
      a: field,
      b: z.literal([said, undefined]),
      c: z.string().overwrite(() => said),
      d: z.date(said),
      e: z.enum([said]).catch(said),
      f: z.string().check(z.property('length', z.number(said))),
      g: z.string({ error: said }).prefault(() => assert.fail('A default was asked for.')),
    }),
    output: said,
    agentText: [{ text: said }],
    target: said,
    handler: said,
    limit: said,
  } as unknown as Operation;
  const problems = problemsIn(
    [wrong],
    [
      { ...added, class: said, retired: said, writtenBy: said },
      { ...viewed, detailKeys: { why: said } },
    ],
  );
  assert.ok(problems.length > 12, problems.join('\n'));
  for (const problem of problems) {
    assert.ok(!problem.includes(said), problem);
    assert.match(problem, /^(sample\.note_add|action sample\.note_(added|viewed)): /);
  }
});
