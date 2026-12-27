import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { catalogue } from './index.ts';
import { noteAdd, sampleActions, wrongWith } from './test-support/samples.ts';

const text = z.string();
const strict = z.strictObject;

const inputProblems = (input: unknown): string[] => wrongWith({ input });

const names = (path: string): string =>
  `its input names the caller in "${path}"; leave the field out: the session says who calls`;
const open = (where: string): string =>
  `${where} lets unknown fields through; make it with z.strictObject`;
const kind = (what: string, path: string): string =>
  `this kind of schema is not allowed in an input: ${what} at "${path}"; name each field in a z.strictObject`;
const converts = (path: string): string =>
  `its input converts whatever comes at "${path}"; write the schema without z.coerce`;

/** The ways one schema can stand inside another, each with the path to what it holds. */
const holders: [string, (inner: z.ZodType) => z.ZodType, string][] = [
  ['an object', (inner) => strict({ inner }), 'x.inner'],
  ['an array', (inner) => z.array(inner), 'x[]'],
  ['a tuple', (inner) => z.tuple([text, inner]), 'x[1]'],
  ['the rest of a tuple', (inner) => z.tuple([text], inner), 'x[]'],
  ['an optional', (inner) => inner.optional(), 'x'],
  ['an exact optional', (inner) => inner.exactOptional(), 'x'],
  ['a nullable', (inner) => inner.nullable(), 'x'],
  ['a nonoptional', (inner) => inner.optional().nonoptional(), 'x'],
  ['a default', (inner) => z._default(inner, {}), 'x'],
  ['a prefault', (inner) => z.prefault(inner, {}), 'x'],
  ['a readonly', (inner) => inner.readonly(), 'x'],
  ['the first of a union', (inner) => z.union([inner, text]), 'x'],
  ['the last of a union', (inner) => z.union([text, inner]), 'x'],
  ['the left of an intersection', (inner) => z.intersection(inner, strict({})), 'x'],
  ['the right of an intersection', (inner) => z.intersection(strict({}), inner), 'x'],
  ['the first of a pipe', (inner) => inner.pipe(z.never()), 'x'],
  ['the last of a pipe', (inner) => z.pipe(text, z.string().pipe(inner as z.ZodString)), 'x'],
  ['a lazy', (inner) => z.lazy(() => inner), 'x'],
  ['a refinement', (inner) => inner.refine(() => true), 'x'],
  ['three of them', (inner) => z.array(z.union([text, inner.optional()])).nullable(), 'x[]'],
];

test('catalogue: an input that names the caller is refused [SR-P8-003]', () => {
  const refused = [
    ...['firm', 'firm_id', 'firmId', 'user', 'user_id', 'userId', 'account', 'account_id'],
    ...['accountId', 'role', 'roles', 'permission', 'permissions', 'practice_firm'],
    ...['FirmId', 'Firm_ID', 'FIRM_ID', 'accountID', 'Firm', '_firm', 'firmid', 'PracticeFirm'],
    ...['practiceFirm', 'User_Id', 'ROLES'],
  ];
  for (const key of refused) {
    assert.deepEqual(inputProblems(strict({ [key]: text })), [names(key)]);
  }

  for (const [holder, hold, path] of holders) {
    assert.deepEqual(
      inputProblems(strict({ x: hold(strict({ firm_id: text })) })),
      [names(`${path}.firm_id`)],
      holder,
    );
  }
  assert.deepEqual(
    inputProblems(
      strict({ user: text, a: strict({ b: z.array(strict({ role: text, ok: text })) }) }),
    ),
    [names('a.b[].role'), names('user')],
  );
  // What a refused field holds is walked as well.
  assert.deepEqual(inputProblems(strict({ firm: strict({ user: text }) })), [
    names('firm'),
    names('firm.user'),
  ]);

  const kept = ['firmware', 'practice_id', 'patient_id', 'role_code_list', 'user_note_id'];
  assert.deepEqual(
    inputProblems(strict(Object.fromEntries(kept.map((key) => [key, text])))),
    [],
    'whole names are compared, not their parts',
  );
  for (const [holder, hold] of holders) {
    assert.deepEqual(inputProblems(strict({ x: hold(strict({ practice_id: text })) })), [], holder);
  }
});

test('catalogue: a field of an input has a plain name [SR-P8-003]', () => {
  const plainly = (at: string): string =>
    `its input has the field "${at}"; write the field name in plain letters, digits and underscores`;
  for (const [key, seen] of [
    ['firm id', 'firm id'],
    ['firm.id', 'firm.id'],
    ['firm/id', 'firm/id'],
    ['firm-id', 'firm-id'],
    ['f\u0131rm', 'f\\u0131rm'], // A dotless i.
    ['fi\u200brm', 'fi\\u200brm'], // A character without width.
    ['f\u0456rm', 'f\\u0456rm'], // A Cyrillic letter.
    ['\ufb01rm', '\\ufb01rm'], // One letter for f and i.
    ['firm\n', 'firm\\n'],
    ['__proto__', '__proto__'],
    ['_note', '_note'],
    ['1st', '1st'],
    ['', ''],
  ] as const) {
    assert.deepEqual(inputProblems(strict({ [key]: text })), [plainly(seen)], seen);
    assert.deepEqual(inputProblems(strict({ x: z.array(strict({ [key]: text })) })), [
      plainly(`x[].${seen}`),
    ]);
  }
  assert.deepEqual(inputProblems(strict({ practiceId2: text, a: text, B_: text })), []);
});

test('catalogue: an input that lets unknown fields through is refused [ADR-006]', () => {
  assert.deepEqual(inputProblems(strict({})), []);
  assert.deepEqual(inputProblems(z.object({ a: text }).strict()), []);

  const loose: [string, z.ZodType][] = [
    ['an object that drops them', z.object({ a: text })],
    ['an empty object that drops them', z.object({})],
    ['a loose object', z.looseObject({ a: text })],
    ['a strict object that was opened', strict({ a: text }).loose()],
    ['a strict object that was made to drop them', strict({ a: text }).strip()],
    ['an object with a catch-all', z.object({ a: text }).catchall(text)],
    ['a catch-all that hides its refusal', z.object({}).catchall(z.never().catch(null as never))],
  ];
  for (const [what, schema] of loose) {
    assert.deepEqual(inputProblems(schema), [open('its input')], what);
    for (const [holder, hold, path] of holders) {
      assert.deepEqual(
        inputProblems(strict({ x: hold(schema) })),
        [open(`the object at "${path}" of its input`)],
        `${what} in ${holder}`,
      );
    }
  }
});

test('catalogue: a schema that hides what it lets through is refused in an input [ADR-006]', () => {
  const refused: [string, z.ZodType][] = [
    ['any', z.any()],
    ['unknown', z.unknown()],
    ['record', z.record(z.string(), text)],
    ['record', z.partialRecord(z.enum(['firm_id']), text)],
    ['map', z.map(text, text)],
    ['set', z.set(text)],
    ['custom', z.custom<string>()],
    ['custom', z.instanceof(Date)],
    ['transform', text.transform((value) => ({ value }))],
    ['transform', z.preprocess((value) => value, strict({}))],
    ['catch', strict({ a: text }).catch({ a: '' })],
    ['success', z.success(text)],
    ['promise', z.promise(text)],
    ['file', z.file()],
  ];
  for (const [what, schema] of refused) {
    assert.deepEqual(inputProblems(strict({ x: schema })), [kind(what, 'x')], what);
    for (const [holder, hold, path] of holders) {
      if (holder === 'the first of a pipe' || holder === 'the last of a pipe') continue;
      assert.deepEqual(
        inputProblems(strict({ x: hold(schema) })),
        [kind(what, path)],
        `${what} in ${holder}`,
      );
    }
  }
  assert.deepEqual(inputProblems(strict({ x: z.json() })), [kind('record', 'x')]);

  for (const schema of [
    z.coerce.string(),
    z.coerce.number(),
    z.coerce.boolean(),
    z.coerce.bigint(),
    z.coerce.date(),
    new z.ZodString({ type: 'string', coerce: 1 as unknown as true }),
    new z.ZodNumber({ type: 'number', coerce: 'yes' as unknown as true }),
  ]) {
    assert.deepEqual(inputProblems(strict({ x: z.array(schema) })), [converts('x[]')]);
  }
});

test('catalogue: an input may hold every plain value and a schema that holds itself', () => {
  assert.deepEqual(
    inputProblems(
      strict({
        text: text.trim().min(1).max(10),
        number: z.number(),
        whole: z.int(),
        big: z.bigint(),
        yes: z.boolean(),
        nothing: z.null(),
        left_out: z.undefined(),
        never: z.never().optional(),
        choice: z.enum(['a', 'b']),
        exact: z.literal(['a', 1]),
        composed: z.templateLiteral(['a-', z.number()]),
        id: z.uuid(),
        day: z.iso.date(),
        at: z.codec(z.iso.datetime(), z.date(), {
          decode: (value) => new Date(value),
          encode: (value) => value.toISOString(),
        }),
        flag: z.stringbool(),
        either: z.discriminatedUnion('is', [
          strict({ is: z.literal('a') }),
          strict({ is: z.literal('b'), more: text }),
        ]),
      }),
    ),
    [],
  );

  const tree = strict({
    label: text,
    get children() {
      return z.array(tree);
    },
  });
  assert.deepEqual(inputProblems(tree), []);
  const wrongTree = strict({
    firm_id: text,
    get children() {
      return z.array(wrongTree);
    },
  });
  assert.deepEqual(inputProblems(strict({ tree: wrongTree })), [names('tree.firm_id')]);
  // One schema that stands in two places is named in both.
  const shared = strict({ role: text });
  assert.deepEqual(inputProblems(strict({ a: shared, b: shared })), [
    names('a.role'),
    names('b.role'),
  ]);
});

test('catalogue: an input that is not an object, or cannot be read, is refused and not thrown', () => {
  const notAnObject = 'its input is not a Zod object; make it with z.strictObject';
  for (const input of [
    text,
    z.array(strict({})),
    strict({}).optional(),
    z.union([strict({}), strict({})]),
    z.any(),
    null,
    'text',
    {},
    { type: 'object', properties: {} },
    { _zod: { traits: {} } },
    () => strict({}),
  ]) {
    assert.deepEqual(inputProblems(input), [notAnObject]);
  }

  const unreadable = 'its input cannot be read to its end; write it without a function that fails';
  const broken = z.lazy((): z.ZodType => {
    throw new Error('sample');
  });
  assert.deepEqual(inputProblems(strict({ x: broken })), [unreadable]);
  const endless = (): z.ZodType => strict({ deeper: z.lazy(endless) });
  assert.deepEqual(inputProblems(strict({ x: z.lazy(endless) })), [unreadable]);

  // The walk and Zod use one answer of a function that could give two.
  let asked = 0;
  const flipping = strict({
    x: z.lazy((): z.ZodType => ((asked += 1) === 1 ? strict({ a: text }) : z.any())),
  });
  assert.deepEqual(inputProblems(flipping), []);
  assert.ok(z.safeParse(flipping, { x: { a: 'a' } }).success);
  assert.ok(!z.safeParse(flipping, { x: { a: 'a', firm_id: 'f' } }).success);

  assert.deepEqual(inputProblems(strict({ x: { _zod: {} } as unknown as z.ZodType })), [
    kind('something that is not a schema', 'x'),
  ]);
});

test('catalogue: the input of a registered entry stays as it was checked [SR-P8-003]', () => {
  const deep = strict({ a: text });
  const input = strict({
    practice_id: text,
    object: deep,
    list: z.array(deep),
    either: z.xor([deep, z.int()]),
    whole: z.int().optional(),
    pair: z.tuple([deep, text]),
    later: z.lazy(() => deep),
    maybe: deep.optional(),
    preset: text.default('p'),
  });
  // Nothing was parsed before: Zod would read a change made after the check.
  const registry = catalogue([{ ...noteAdd, input }], sampleActions);
  assert.ok(registry.ok);
  const held = registry.find('sample.note_add')?.input;
  assert.equal(held, input);

  const { shape } = input;
  const changes: [string, object, string, unknown][] = [
    ['a field of the caller', shape, 'firm_id', text],
    ['another field', shape, 'practice_id', z.any()],
    ['a deeper field', deep.shape, 'firm_id', text],
    ['the shape', input._zod.def, 'shape', { firm_id: text }],
    ['the catch-all', input._zod.def, 'catchall', z.any()],
    ['the deeper catch-all', deep._zod.def, 'catchall', z.any()],
    ['the item of a list', shape.list._zod.def, 'element', z.any()],
    ['an option', shape.either._zod.def.options, '0', z.any()],
    ['the options', shape.either._zod.def, 'options', [z.any()]],
    ['an item of a pair', shape.pair._zod.def.items, '0', z.any()],
    ['the rest of a pair', shape.pair._zod.def, 'rest', z.any()],
    ['what a lazy holds', shape.later._zod, 'innerType', z.any()],
    ['the function of a lazy', shape.later._zod.def, 'getter', () => z.any()],
    ['what an optional holds', shape.maybe._zod.def, 'innerType', z.any()],
    ['what a text converts', shape.practice_id._zod.def, 'coerce', true],
  ];
  for (const [what, target, key, value] of changes) {
    assert.throws(() => Object.assign(target, { [key]: value }), TypeError, what);
    assert.throws(() => Object.defineProperty(target, key, { value }), TypeError, what);
  }

  const a = { a: 'a' };
  const good = { practice_id: 'p', object: a, list: [a], either: 1, pair: [a, 't'], later: a };
  assert.deepEqual(z.parse(input, good), { ...good, preset: 'p' });
  const extra = { a: 'a', firm_id: 'f' };
  for (const wrong of [
    { firm_id: 'f' },
    { practice_id: 1 },
    { object: extra },
    { list: [extra] },
    { either: extra },
    { pair: [extra, 't'] },
    { later: extra },
    { maybe: extra },
  ]) {
    assert.ok(!z.safeParse(input, { ...good, ...wrong }).success, JSON.stringify(wrong));
  }

  const described = z.toJSONSchema(input);
  assert.equal(described.additionalProperties, false);
  assert.deepEqual(described.required, [
    ...['practice_id', 'object', 'list', 'either', 'pair', 'later', 'preset'],
  ]);
  const extended = input.extend({ more: text });
  assert.ok(z.safeParse(extended, { ...good, more: 'm' }).success);
  assert.ok(!z.safeParse(extended, { ...good, more: 'm', firm_id: 'f' }).success);
  // What an input is made of is shared, and goes on being used elsewhere.
  assert.equal(z.parse(shape.either.describe('One or the other.'), 1), 1);
  assert.equal(z.parse(shape.whole.unwrap().min(1), 1), 1);
  assert.ok(
    catalogue(
      [
        { ...noteAdd, input },
        { ...noteAdd, name: 'a.b', input: extended },
      ],
      sampleActions,
    ).ok,
  );

  // An entry that is refused leaves its schemas as they were.
  const free = strict({ firm_id: text });
  assert.equal(inputProblems(free).length, 1);
  assert.ok(!Object.isFrozen(free.shape));
});

test('catalogue: an output is an object, strict or not', () => {
  assert.deepEqual(wrongWith({ output: z.object({ firm_id: z.unknown() }) }), []);
  for (const output of [
    text,
    z.array(z.object({})),
    z.object({}).nullable(),
    null,
    'text',
    {},
    { _zod: { traits: {} } },
  ]) {
    assert.deepEqual(wrongWith({ output }), [
      'its output is not a Zod object; make it with z.object',
    ]);
  }
});
