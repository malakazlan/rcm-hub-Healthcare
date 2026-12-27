import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { catalogue } from './index.ts';
import { noteRead, problemsOf, sampleActions, wrongWith } from './test-support/samples.ts';

const text = z.string();
const strict = z.strictObject;

/** What is wrong with the input of an entry that has no key. */
const inputProblems = (input: unknown): string[] =>
  problemsOf({ ...noteRead, input }).map((problem) => problem.replace(/^sample\.note_read: /, ''));
/** The same of an entry with a client key. */
const keyedProblems = (input: unknown): string[] => wrongWith({ input });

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

const hasDefault = (path: string): string =>
  `its input has a default at "${path}"; an entry with a client key takes none: let the handler apply it, once the key is claimed on what was sent`;
const cannotCarry = (what: string, path: string): string =>
  `its input holds ${what} at "${path}", which JSON cannot carry unchanged; an entry with a client key takes text, numbers, yes or no, lists and objects`;
const canChange = (path: string): string =>
  `its input has a function at ${path === '' ? 'the top' : `"${path}"`} that can change what comes; an entry with a client key takes what was sent: check it with refine, and let the handler change it`;
const hasCondition = (path: string): string =>
  `its input has a check at "${path}" with a condition of its own (when), which can change what comes; an entry with a client key takes what was sent: leave the condition out`;
const notListed = (check: string, path: string): string =>
  `its input has the check ${check} at "${path}", which is not on the list for an entry with a client key; leave it out`;

test('catalogue: a keyed operation takes no input that differs between two sendings [ADR-040]', () => {
  const toDate = z.codec(text, z.string(), { decode: (value) => value, encode: (value) => value });
  const never = (): never => assert.fail('The catalogue runs no function of a schema.');
  // Past the types, which know texts and numbers alone.
  const ofEnum = (value: unknown): z.ZodType => z.enum({ a: 'a', b: value as string });
  // Zod's types name it for `refine` alone, and every check takes it.
  const when: object = { when: never };
  const refused: [string, z.ZodType, (path: string) => string][] = [
    ['a date', z.date(), (path) => cannotCarry('a date', path)],
    ['a big integer', z.bigint(), (path) => cannotCarry('a big integer', path)],
    ['a big integer of 64 bits', z.int64(), (path) => cannotCarry('a big integer', path)],
    ['undefined', z.undefined(), (path) => cannotCarry('undefined', path)],
    ['a literal big integer', z.literal(1n), (path) => cannotCarry('a big integer', path)],
    ['a literal undefined', z.literal(['a', undefined]), (path) => cannotCarry('undefined', path)],
    ['a literal without end', z.literal(Infinity), (path) => cannotCarry('no finite number', path)],
    ['one below all', z.literal(['a', -Infinity]), (path) => cannotCarry('no finite number', path)],
    [
      'a literal that is no number',
      z.literal(NaN),
      (path) => cannotCarry('no finite number', path),
    ],
    ['an enum without end', ofEnum(Infinity), (path) => cannotCarry('no finite number', path)],
    ['an enum that is no number', ofEnum(NaN), (path) => cannotCarry('no finite number', path)],
    ['an enum of a big integer', ofEnum(1n), (path) => cannotCarry('a big integer', path)],
    ['an enum of undefined', ofEnum(undefined), (path) => cannotCarry('undefined', path)],
    ['a refine with a condition', text.refine(never, when), hasCondition],
    ['a length with a condition', text.check(z.minLength(1, when)), hasCondition],
    ['a format with a condition', text.check(z.regex(/a/, when)), hasCondition],
    ['a schema that is a check with one', z.uuid(when), hasCondition],
    ['a normal form', text.normalize('NFC'), canChange],
    ['a slug', text.slugify(), canChange],
    ['a codec', toDate, canChange],
    ['a yes or no from a text', z.stringbool(), canChange],
    ['an overwrite', text.overwrite(never), canChange],
    ['an overwrite of a number', z.number().overwrite(never), canChange],
    ['an overwrite after a trim', text.trim().overwrite(never), canChange],
    ['a check that is given all', text.check(never), canChange],
    ['a superRefine', text.superRefine(never), canChange],
    ['a default given as a value', text.default('a'), hasDefault],
    ['a default given as a function', text.default(never), hasDefault],
    ['a prefault given as a value', text.prefault('a'), hasDefault],
    ['a prefault given as a function', text.prefault(never), hasDefault],
    ['a default with a check after it', text.default(never).refine(never), hasDefault],
  ];
  for (const [what, schema, problem] of refused) {
    // An entry without a key takes each, as before.
    assert.deepEqual(inputProblems(strict({ x: schema })), [], what);
    assert.deepEqual(keyedProblems(strict({ x: schema })), [problem('x')], what);
    for (const [holder, hold, path] of holders) {
      const own = holder === 'a default' || holder === 'a prefault' ? [hasDefault('x')] : [];
      // A default in a default is told twice, for each of them.
      assert.deepEqual(
        keyedProblems(strict({ x: hold(schema) })),
        [...own, problem(path)].sort(),
        `${what} in ${holder}`,
      );
    }
  }

  // Refused with a key and without one, and told once.
  for (const [schema, problem] of [
    [z.map(text, text), kind('map', 'x')],
    [z.set(text), kind('set', 'x')],
    [z.symbol(), kind('symbol', 'x')],
    [z.function(), kind('function', 'x')],
    [z.custom<string>(), kind('custom', 'x')],
    [z.nan(), kind('nan', 'x')],
    [z.void(), kind('void', 'x')],
    [text.catch('a'), kind('catch', 'x')],
    [text.transform(never), kind('transform', 'x')],
    [z.preprocess(never, text), kind('transform', 'x')],
    [z.coerce.string(), converts('x')],
    [z.coerce.date(), converts('x')],
    [z.coerce.bigint(), converts('x')],
  ] as const) {
    assert.deepEqual(inputProblems(strict({ x: schema })), [problem]);
    assert.deepEqual(keyedProblems(strict({ x: schema })), [problem]);
  }

  // The top of the input is looked at as every object in it.
  assert.deepEqual(keyedProblems(strict({ x: text }).superRefine(never)), [canChange('')]);
  assert.deepEqual(keyedProblems(strict({ x: text }).refine(never)), []);
  // A key of another kind is not made of what was sent.
  const job = { callers: ['job'], idempotency: 'step_key' };
  assert.deepEqual(wrongWith({ ...job, input: strict({ x: z.date(), y: text.default('a') }) }), []);
});

test('catalogue: a keyed operation takes every plain value, and the checks of a closed list [ADR-040]', () => {
  const plain = {
    whole: z.int().min(1).max(9).multipleOf(2),
    amount: z.number().gt(0).lt(9),
    choice: z.enum(['a', 'b']).optional(),
    exact: z.literal(['a', 1, true, null]),
    composed: z.templateLiteral(['a-', z.number()]),
    id: z.uuid(),
    day: z.iso.date().nullable(),
    code: text.regex(/^a/).startsWith('a').length(3),
    list: z
      .array(strict({ yes: z.boolean(), none: z.null() }))
      .min(1)
      .max(5)
      .readonly(),
    own: text
      .min(1)
      .max(9)
      .refine(() => true),
    said: text.check(z.describe('a text'), z.meta({ title: 'a text' })),
    // Zod's own changes of a text, that hold nothing beside it.
    trimmed: text.trim(),
    small: text.toLowerCase(),
    large: text.toUpperCase(),
    checked: text.check(z.trim(), z.minLength(1)),
  };
  for (const [name, schema] of Object.entries(plain)) {
    assert.deepEqual(keyedProblems(strict({ [name]: schema })), [], name);
  }
  assert.deepEqual(keyedProblems(strict(plain)), []);

  // What looks like one of them and is not.
  for (const change of [
    (input: string) => input.trimStart(),
    (input: string) => `${input.trim()}${String(Math.random())}`,
    String.prototype.trim.bind('a'),
  ]) {
    assert.deepEqual(keyedProblems(strict({ x: text.overwrite(change) })), [canChange('x')]);
  }
  const lying = Object.assign((input: string) => input, {
    toString: () => '(input) => input.trim()',
  });
  assert.deepEqual(keyedProblems(strict({ x: text.overwrite(lying) })), [canChange('x')]);

  // The code of `normalize` and of `slugify` names what stands beside it, here another thing.
  let times = 0;
  const util = { slugify: (input: string) => `${input}${String((times += 1))}` };
  const form = { toString: () => ((times += 1) % 2 === 0 ? 'NFC' : 'NFD') } as unknown as string;
  for (const change of [
    text.overwrite((input) => util.slugify(input)),
    text.overwrite((input) => input.normalize(form)),
  ]) {
    assert.deepEqual(keyedProblems(strict({ x: change })), [canChange('x')]);
  }

  // A check that Zod has and the list has not, and one that Zod does not have yet.
  assert.deepEqual(keyedProblems(strict({ x: text.check(z.property('length', z.int())) })), [
    notListed('"property"', 'x'),
  ]);
  const later = new z.core.$ZodCheck({ check: 'of a later version' });
  later._zod.check = () => undefined;
  assert.deepEqual(keyedProblems(strict({ x: z.array(text.check(later)) })), [
    notListed('"of a later version"', 'x[]'),
  ]);
  const itself = new z.ZodString({ type: 'string', check: 'later' } as z.core.$ZodStringDef);
  assert.deepEqual(keyedProblems(strict({ x: itself })), [notListed('"later"', 'x')]);
  assert.deepEqual(inputProblems(strict({ x: text.check(later), y: itself })), []);
});

test('catalogue: a format of a keyed input leaves the text as it is, or makes the same of the same [ADR-040]', () => {
  const [day, time] = ['2026-12-27', '10:30:00'];
  /** One text of each format there is, which comes out as it went in. */
  const kept: [z.ZodType, string][] = [
    [z.email(), 'a.note@example.com'],
    [z.guid(), '0193a000-0000-7000-8000-0000000000a1'],
    [z.uuid(), '0193a000-0000-7000-8000-0000000000A1'],
    [z.uuidv4(), '0193a000-0000-4000-8000-0000000000a1'],
    [z.uuidv6(), '0193a000-0000-6000-8000-0000000000a1'],
    [z.uuidv7(), '0193a000-0000-7000-8000-0000000000a1'],
    [z.emoji(), '\u2705'],
    [z.nanoid(), 'a'.repeat(21)],
    [z.cuid2(), 'a12345678'],
    [z.ulid(), '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    [z.xid(), 'a'.repeat(20)],
    [z.ksuid(), 'a'.repeat(27)],
    [z.ipv4(), '192.0.2.1'],
    [z.ipv6(), '2001:DB8:0::1'],
    [z.mac(), '00:00:5e:00:53:01'],
    [z.cidrv4(), '192.0.2.0/24'],
    [z.cidrv6(), '2001:DB8::/32'],
    [z.base64(), 'YQ=='],
    [z.base64url(), 'YQ'],
    [z.e164(), '+12025550100'],
    [z.creditCard(), '4111 1111 1111 1111'],
    [z.iban(), 'GB82WEST12345698765432'],
    [z.jwt(), `${btoa('{"alg":"none"}')}.a.b`],
    [z.hostname(), 'EXAMPLE.com'],
    [z.hex(), 'aF'],
    [z.currencyCode(), 'USD'],
    [z.iso.date(), day],
    [z.iso.time(), time],
    [z.iso.datetime(), `${day}T${time}Z`],
    [z.iso.duration(), 'P1D'],
    [z.hash('md5'), 'a'.repeat(32)],
    [z.stringFormat('own', () => true), ' a\n'],
    [text.regex(/a/), ' a\n'],
    [text.includes('a'), ' a\n'],
    [text.startsWith(' '), ' a\n'],
    [text.endsWith('\n'), ' a\n'],
    [text.check(z.lowercase()), ' a\n'],
    [text.check(z.uppercase()), ' A\n'],
  ];
  // It is kept in Zod for old programs only.
  const { cuid } = z as unknown as Record<string, () => z.ZodType>;
  assert.ok(cuid);
  kept.push([cuid(), 'c12345678']);
  for (const [schema, sent] of kept) {
    assert.deepEqual(keyedProblems(strict({ x: schema })), [], sent);
    assert.equal(z.parse(schema, sent), sent);
  }
  // The two that write the text anew, each the same way every time.
  for (const [schema, sent, came] of [
    [z.url(), ' https://EXAMPLE.com/a\n', 'https://EXAMPLE.com/a'],
    [z.httpUrl(), ' https://EXAMPLE.com/a\tb ', 'https://EXAMPLE.com/ab'],
    [z.url({ normalize: true }), ' https://EXAMPLE.com', 'https://example.com/'],
  ] as const) {
    assert.deepEqual(keyedProblems(strict({ x: schema })), []);
    assert.deepEqual([z.parse(schema, sent), z.parse(schema, sent)], [came, came]);
    assert.equal(z.parse(schema, came), came);
  }

  // Every function of Zod that gives a format is above: a new one has to be looked at.
  const formatOf = (schema: unknown): string | null => {
    if (!(schema instanceof z.core.$ZodType)) return null;
    const { check, format } = { ...schema._zod.def } as { check?: string; format?: string };
    return check === 'string_format' ? (format ?? null) : null;
  };
  const above = new Set([...kept.map(([schema]) => formatOf(schema)), 'url']);
  let found = 0;
  for (const [name, make] of Object.entries({ ...z, ...z.iso })) {
    // What parses later, and fails later.
    if (/async/i.test(name)) continue;
    let format: string | null = null;
    try {
      format = formatOf((make as () => unknown)());
    } catch {
      // It is no function, or asks for something.
    }
    if (format === null) continue;
    found += 1;
    assert.ok(above.has(format), `${name}: ${format}`);
  }
  assert.ok(found >= 31, String(found));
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
    trimmed: text.trim().optional(),
    long: text.min(2).optional(),
    fine: text.refine(() => true).optional(),
  });
  // Nothing was parsed before: Zod would read a change made after the check.
  const registry = catalogue([{ ...noteRead, input }], sampleActions);
  assert.ok(registry.ok);
  const held = registry.find('sample.note_read')?.input;
  assert.equal(held, input);

  const { shape } = input;
  /** The definition of the one check of a schema. */
  const checkOf = (schema: z.ZodType): object => {
    const [check, ...more] = schema._zod.def.checks ?? [];
    assert.ok(check && more.length === 0);
    return check._zod.def;
  };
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
    ['the function of a trim', checkOf(shape.trimmed.unwrap()), 'tx', () => 'another'],
    ['the length of a check', checkOf(shape.long.unwrap()), 'minimum', 0],
    ['the condition of a check', checkOf(shape.long.unwrap()), 'when', () => false],
    ['a condition where there was none', checkOf(shape.fine.unwrap()), 'when', () => false],
    ['the function of a refine', checkOf(shape.fine.unwrap()), 'fn', () => true],
    ['what a text converts', shape.practice_id._zod.def, 'coerce', true],
  ];
  for (const [what, target, key, value] of changes) {
    assert.throws(() => Object.assign(target, { [key]: value }), TypeError, what);
    assert.throws(() => Object.defineProperty(target, key, { value }), TypeError, what);
  }

  const a = { a: 'a' };
  const good = { practice_id: 'p', object: a, list: [a], either: 1, pair: [a, 't'], later: a };
  assert.deepEqual(z.parse(input, good), { ...good, preset: 'p' });
  // Each change of a check threw, and the checks do what they did.
  assert.equal(z.parse(input, { ...good, trimmed: ' a ' }).trimmed, 'a');
  assert.ok(!z.safeParse(input, { ...good, long: 'a' }).success);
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
  assert.equal(z.parse(shape.trimmed.unwrap().max(1).describe('One letter.'), ' a '), 'a');
  assert.ok(
    catalogue(
      [
        { ...noteRead, input },
        { ...noteRead, name: 'a.b', input: extended },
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
