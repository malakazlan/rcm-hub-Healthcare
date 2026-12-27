import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as exported from './index.ts';
import {
  defineSetting,
  levels,
  modules,
  productSettings,
  secondPersonNeeded,
  secondPersons,
  settingsCatalogue,
  units,
  weakerDirections,
  type SettingEntry,
} from './index.ts';
import {
  problemsOf,
  sampleDays,
  sampleFixed,
  samplePhone,
  samplePlace,
  settingOf,
  wrongWith,
} from './test-support/samples.ts';

const required = ['key', 'module', 'type', 'level', 'default', 'change', 'secondPerson', 'weaker'];
const optional = ['unit', 'practiceMayOverride'];
const samples = [sampleDays, samplePlace, samplePhone, sampleFixed];
const release = { by: 'release' };
const byPermission = {
  by: 'permission',
  permission: 'sample.settings.manage',
  reauthentication: true,
};

/** What is changed in an entry that protects something, so that it protects nothing. */
const protectsNothing = { weaker: 'none', secondPerson: 'never' };

const without = (entry: object, field: string): object =>
  Object.fromEntries(Object.entries(entry).filter(([key]) => key !== field));

const failing = (what: string): PropertyDescriptor & ThisType<unknown> => ({
  enumerable: true,
  get: () => assert.fail(`The list asked for ${what}.`),
});

/** A proxy that throws when anything at all is asked of it. */
const trapped = (target: object): object =>
  new Proxy(
    target,
    new Proxy({}, { get: (_, trap) => () => assert.fail(`The list ran ${String(trap)}.`) }),
  );

const revoked = (target: object): object => {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
};

test('settings: an entry says all that the catalogue asks, or the list is refused [FR-P6-002]', () => {
  assert.deepEqual(problemsOf(samples), []);
  assert.deepEqual(problemsOf([]), []);

  for (const entry of samples) {
    for (const field of required) {
      const expected = [{ code: `${field}_missing`, key: field === 'key' ? 'entry 1' : entry.key }];
      assert.deepEqual(problemsOf([without(entry, field)]), expected);
      assert.deepEqual(problemsOf([{ ...entry, [field]: undefined }]), expected);
    }
  }
  for (const field of optional) {
    assert.deepEqual(problemsOf([without(sampleDays, field)]), []);
    assert.deepEqual(problemsOf([{ ...sampleDays, [field]: undefined }]), []);
  }

  for (const field of [...required, ...optional]) {
    const expected = [{ code: `${field}_form`, key: field === 'key' ? 'entry 1' : 'sample.days' }];
    for (const value of [null, {}, [], () => 1, Symbol('a'), 1n]) {
      assert.deepEqual(problemsOf([{ ...sampleDays, [field]: value }]), expected, field);
    }
  }
  for (const field of ['weakr', 'toString', 'range', '__proto__']) {
    const entry = Object.defineProperty({ ...sampleDays }, field, { value: 1, enumerable: true });
    assert.deepEqual(problemsOf([entry]), [{ code: 'unknown_field', key: 'sample.days' }]);
  }
});

test('settings: the lists that an entry is written from are closed [FR-P6-002]', () => {
  assert.deepEqual(modules, [
    ...['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'],
    ...['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11'],
  ]);
  assert.deepEqual(levels, ['platform', 'firm', 'practice', 'insurer']);
  assert.deepEqual(units, ['days', 'hours', 'minutes', 'count']);
  assert.deepEqual(secondPersons, ['never', 'to_weaken', 'always']);
  assert.deepEqual(weakerDirections, ['lower', 'higher', 'ordered', 'none']);
});

test('settings: a field that is not of its form is refused [FR-P6-002]', () => {
  const change = (part: object): object => ({ ...byPermission, ...part });
  const whole = (min: unknown, max: unknown): object => ({ kind: 'whole', min, max });
  const [least, most] = [-2147483648, 2147483647];
  const forms: [string, unknown[], unknown[]][] = [
    ['module', [...modules], ['P0', 'P10', 'B0', 'B12', 'p1', 'P1 ', 'toString', 1]],
    ['level', ['firm'], ['Firm', 'client', '', 0]],
    ['secondPerson', ['to_weaken', 'always'], ['sometimes', 'none', false]],
    ['weaker', ['lower', 'higher'], ['down', 'Lower', '', false]],
    ['unit', [...units], ['day', 'seconds', '', 1]],
    ['practiceMayOverride', [false], ['true', 1, 0]],
    [
      'change',
      [byPermission, change({ permission: 'a.b' }), change({ permission: 'a1.b_2.c.d' })],
      [
        ...['release', { by: 'person' }, { ...release, reauthentication: true }],
        ...[{ by: 'permission' }, without(byPermission, 'reauthentication')],
        ...[without(byPermission, 'permission'), change({ also: 1 }), change({ by: 'release' })],
        ...[change({ reauthentication: 'yes' }), change({ permission: 'sample' })],
        ...[change({ permission: 'Sample.manage' }), change({ permission: 'a.b.c.d.e' })],
        ...[change({ permission: 'a.b\n' }), change({ permission: 1 })],
      ],
    ],
    [
      'type',
      [whole(10, 10), whole(least, most)],
      [
        ...['whole', { kind: 'text' }, { kind: 'whole' }, { kind: 'whole', min: 1 }],
        ...[whole('1', 30), whole(1, '30'), whole(1.5, 30), whole(1, 30.5), whole(-0, 30)],
        ...[whole(1, Infinity), whole(NaN, 30), whole(1, most + 1), whole(least - 1, 30)],
        ...[
          { ...whole(1, 30), step: 1 },
          { ...whole(1, 30), kind: 'choice' },
        ],
        { kind: 'phone', country: 'us' },
      ],
    ],
  ];
  for (const [field, right, wrong] of forms) {
    for (const value of right) assert.deepEqual(wrongWith(sampleDays, { [field]: value }), []);
    for (const value of wrong) {
      assert.deepEqual(wrongWith(sampleDays, { [field]: value }), [`${field}_form`], field);
    }
  }
  for (const level of levels) assert.deepEqual(wrongWith(samplePhone, { level }), []);

  const letters = Array.from('abcdefghijklmnopqrst');
  const long = 'a'.repeat(40);
  const choice = (values: unknown): string[] =>
    wrongWith(samplePlace, { type: { kind: 'choice', values } });
  for (const values of [
    ['mixed', 'b'],
    [...letters.slice(1), 'mixed'],
    ['mixed', long],
  ]) {
    assert.deepEqual(choice(values), []);
  }
  for (const values of [
    ...[[], ['mixed'], [...letters, 'mixed'], ['mixed', 'mixed'], ['mixed', `${long}a`]],
    ...[
      ['mixed', 'B'],
      ['mixed', '1a'],
      ['mixed', ''],
      ['mixed', 'b\n'],
      ['mixed', 1],
    ],
    ...['mixed', { 0: 'mixed', 1: 'b', length: 2 }],
  ]) {
    assert.deepEqual(choice(values), ['type_form']);
  }

  const longest = `a.${'b'.repeat(98)}`;
  for (const key of ['a.b', 'a1.b_2', 'a.b.c.d', longest]) {
    assert.deepEqual(problemsOf([{ ...sampleDays, key }]), []);
  }
  for (const key of ['a', 'a.b.c.d.e', 'A.b', '1a.b', 'a..b', '.a', 'a.b\n', `${longest}b`]) {
    assert.deepEqual(problemsOf([sampleFixed, { ...sampleDays, key }]), [
      { code: 'key_form', key: 'entry 2' },
    ]);
  }
});

test('settings: a direction is always stated, and "none" needs no second person [FR-P6-002]', () => {
  // @ts-expect-error The direction is left out.
  const undirected: SettingEntry = without(sampleDays, 'weaker') as Omit<SettingEntry, 'weaker'>;
  assert.deepEqual(problemsOf([undirected]), [{ code: 'weaker_missing', key: 'sample.days' }]);

  const none = settingOf(sampleDays, { weaker: 'none', secondPerson: 'never' });
  assert.equal(secondPersonNeeded(none, '10', '1'), false);
  assert.equal(secondPersonNeeded(none, '10', '30'), false);
  assert.deepEqual(wrongWith(samplePhone, { change: byPermission, secondPerson: 'always' }), [
    'always_without_direction',
  ]);
  assert.deepEqual(wrongWith(samplePhone, { change: byPermission, secondPerson: 'to_weaken' }), [
    'to_weaken_without_direction',
  ]);
});

test('settings: what can weaken a protection always needs a second person [FR-P6-005]', () => {
  for (const [entry, weaker] of [
    [sampleDays, 'lower'],
    [sampleDays, 'higher'],
    [samplePlace, 'ordered'],
  ] as const) {
    assert.deepEqual(wrongWith(entry, { weaker, secondPerson: 'never' }), [
      'direction_without_second_person',
    ]);
    assert.deepEqual(wrongWith(entry, { weaker, secondPerson: 'to_weaken' }), []);
    assert.deepEqual(wrongWith(entry, { weaker, secondPerson: 'always' }), []);
  }
});

test('settings: what can weaken a protection has a default, and no practice of its own value [FR-P6-005]', () => {
  for (const [entry, weaker] of [
    [sampleDays, 'lower'],
    [sampleDays, 'higher'],
    [samplePlace, 'ordered'],
  ] as const) {
    // With no value in force there is nothing to judge the first one against.
    assert.deepEqual(wrongWith(entry, { weaker, default: 'none' }), ['direction_without_default']);
    // For a practice without its own value, the firm's would be in force.
    assert.deepEqual(wrongWith(entry, { weaker, level: 'firm', practiceMayOverride: true }), [
      'direction_with_override',
    ]);
  }
  const free = { ...sampleDays, ...protectsNothing };
  assert.deepEqual(wrongWith(free, { default: 'none', practiceMayOverride: true }), []);
});

test('settings: an entry that contradicts itself is refused, each way with its code [FR-P6-002]', () => {
  const unsigned = { change: { ...byPermission, reauthentication: false } };
  const second = 'second_person_without_reauthentication';
  const cases: [object, object, string[]][] = [
    [sampleDays, { weaker: 'ordered' }, ['ordered_without_choice']],
    [samplePlace, { weaker: 'lower' }, ['direction_without_whole']],
    [samplePlace, { weaker: 'higher' }, ['direction_without_whole']],
    ...['lower', 'higher', 'ordered'].map((weaker): [object, object, string[]] => [
      samplePhone,
      { weaker, change: byPermission, secondPerson: 'to_weaken', default: '+12025550123' },
      ['phone_with_direction'],
    ]),
    [sampleDays, { type: { kind: 'whole', min: 11, max: 10 } }, ['range_reversed']],
    [samplePlace, { type: { kind: 'choice', values: ['none', 'mixed'] } }, ['choice_named_none']],
    ...['lower', 'higher'].map((weaker): [object, object, string[]] => [
      sampleFixed,
      { weaker },
      ['direction_without_second_person', 'fixed_with_direction'],
    ]),
    ...['always', 'to_weaken'].map((secondPerson): [object, object, string[]] => [
      sampleFixed,
      { secondPerson },
      [`${secondPerson}_without_direction`, 'fixed_with_second_person'],
    ]),
    // A direction and a second person come together, so each is seen here without the other.
    [
      sampleDays,
      { ...unsigned, secondPerson: 'never' },
      ['direction_without_second_person', 'direction_without_reauthentication'],
    ],
    ...['always', 'to_weaken'].map((secondPerson): [object, object, string[]] => [
      samplePhone,
      { secondPerson },
      [`${secondPerson}_without_direction`, second],
    ]),
    [sampleDays, unsigned, [second, 'direction_without_reauthentication']],
    ...['platform', 'practice', 'insurer'].map((level): [object, object, string[]] => [
      samplePhone,
      { level, practiceMayOverride: true },
      ['override_outside_firm'],
    ]),
    [sampleFixed, { default: 'none' }, ['fixed_without_default']],
    [samplePlace, { unit: 'days' }, ['unit_without_whole']],
    [samplePhone, { unit: 'count' }, ['unit_without_whole']],
  ];
  for (const [entry, changed, codes] of cases) assert.deepEqual(wrongWith(entry, changed), codes);
});

test('settings: a default is a value of the type, or none [FR-P6-002]', () => {
  const outside: [object, unknown[], unknown[]][] = [
    [sampleDays, [1, 30], [0, 31, 1.5, NaN, '10', 'text']],
    [samplePlace, ['open', 'closed'], ['shut', 'Open', 0]],
    [{ ...sampleDays, ...protectsNothing }, [30, 'none'], [31]],
    [{ ...samplePlace, ...protectsNothing }, ['open', 'none'], ['shut']],
    [samplePhone, ['none', '+12025550123'], ['12025550123', 12025550123, '']],
    [{ ...sampleDays, type: { kind: 'whole', min: -1, max: 1 } }, [0, -1], [-0, '0']],
  ];
  for (const [entry, right, wrong] of outside) {
    for (const value of right) assert.deepEqual(wrongWith(entry, { default: value }), []);
    for (const value of wrong) {
      assert.deepEqual(wrongWith(entry, { default: value }), ['default_outside_type']);
    }
  }
});

test('settings: only an entry that says so falls back to the firm [ADR-049]', () => {
  const firmPhone = { ...samplePhone, level: 'firm' };
  assert.equal(settingOf(firmPhone, { practiceMayOverride: true }).practiceMayOverride, true);
  assert.equal(settingOf(firmPhone, { practiceMayOverride: false }).practiceMayOverride, false);
  assert.equal(settingOf(firmPhone).practiceMayOverride, false);
  assert.equal(settingOf(samplePhone).practiceMayOverride, false);
  assert.deepEqual(wrongWith(samplePhone, { practiceMayOverride: false }), []);
  assert.deepEqual(wrongWith(samplePhone, { practiceMayOverride: true }), [
    'override_outside_firm',
  ]);
  const product = settingsCatalogue(productSettings);
  assert.ok(product.ok);
  const settings = Object.values(product.settings);
  assert.deepEqual(
    settings.filter((setting) => setting.practiceMayOverride).map(({ key }) => key),
    ['firm.callback_number'],
  );
});

test('settings: a key is declared once, and a list holds at most 500 entries [FR-P6-002]', () => {
  assert.deepEqual(problemsOf([sampleDays, samplePlace, { ...samplePhone, key: 'sample.days' }]), [
    { code: 'key_twice', key: 'sample.days' },
  ]);
  // Also when one of the two is wrong in itself.
  assert.deepEqual(problemsOf([{ ...sampleDays, level: 'x' }, sampleDays]), [
    { code: 'level_form', key: 'sample.days' },
    { code: 'key_twice', key: 'sample.days' },
  ]);
  const many = Array.from({ length: 501 }, (_, index) => ({
    ...sampleDays,
    key: `sample.days_${String(index)}`,
  }));
  assert.deepEqual(problemsOf(many.slice(0, 500)), []);
  assert.deepEqual(problemsOf(many), [{ code: 'too_many', key: 'list' }]);
});

test('settings: every problem of every entry is told, in the order of the list [FR-P6-002]', () => {
  assert.deepEqual(
    problemsOf([{ ...sampleDays, module: 'X', weaker: 'x' }, null, samplePlace, { key: 'a.b' }]),
    [
      { code: 'module_form', key: 'sample.days' },
      { code: 'weaker_form', key: 'sample.days' },
      { code: 'not_an_entry', key: 'entry 2' },
      ...required.slice(1).map((field) => ({ code: `${field}_missing`, key: 'a.b' })),
    ],
  );
});

test('settings: nothing of an entry is run, and only its own plain fields count [FR-P6-002]', () => {
  for (const [field, held] of Object.entries(sampleDays) as [string, unknown][]) {
    const key = field === 'key' ? 'entry 1' : 'sample.days';
    const expected = [{ code: `${field}_form`, key }];
    const computed = Object.defineProperty({ ...sampleDays }, field, failing(field));
    assert.deepEqual(problemsOf([computed]), expected);
    assert.equal(defineSetting(computed), computed);
    const hidden = Object.defineProperty({ ...sampleDays }, field, { enumerable: false });
    assert.deepEqual(problemsOf([hidden]), expected);
    const target = typeof held === 'object' && held !== null ? held : {};
    for (const proxy of [trapped(target), revoked(target), new Proxy(target, {})]) {
      assert.deepEqual(problemsOf([{ ...sampleDays, [field]: proxy }]), expected);
    }
    // An inherited field does not count, nor does the object that inherits it.
    const parent = Object.create({ [field]: held }) as object;
    assert.deepEqual(problemsOf([Object.assign(parent, without(sampleDays, field))]), [
      { code: 'not_plain', key },
      ...(required.includes(field) ? [{ code: `${field}_missing`, key }] : []),
    ]);
  }
  assert.equal(Object.keys(sampleDays).length, required.length + optional.length);

  const extra = Object.defineProperty({ ...sampleDays }, 'extra', failing('extra'));
  assert.deepEqual(problemsOf([extra]), [{ code: 'unknown_field', key: 'sample.days' }]);
  assert.deepEqual(wrongWith(sampleDays, { [Symbol('extra')]: 1 }), ['not_plain']);
  assert.deepEqual(problemsOf([Object.assign(Object.create(null), sampleDays)]), []);
});

test('settings: the parts inside an entry are read the same way [FR-P6-002]', () => {
  const part = (held: object, name: string, field: PropertyDescriptor): object =>
    Object.defineProperty({ ...held }, name, field);
  for (const [field, held, name] of [
    ['type', sampleDays.type, 'min'],
    ['change', byPermission, 'reauthentication'],
  ] as const) {
    for (const wrong of [
      part(held, name, failing(name)),
      part(held, name, { enumerable: false }),
      part(held, 'extra', failing('extra')),
      Object.assign(Object.create({}) as object, held),
      { ...held, [Symbol('extra')]: 1 },
    ]) {
      assert.deepEqual(wrongWith(sampleDays, { [field]: wrong }), [`${field}_form`]);
    }
  }
  const hole = ['open', 'mixed'];
  hole.length = 3;
  class List extends Array<string> {}
  for (const values of [
    ...[hole, Object.assign(hole.slice(), { extra: 1 }), List.from(['open', 'mixed'])],
    Object.assign(['open', 'mixed'], { extra: 1 }),
    Object.defineProperty(['open', 'mixed'], 0, failing('0')),
    Object.defineProperty(['open', 'mixed'], 0, { enumerable: false }),
    ...[trapped(['open', 'mixed']), revoked([]), new Proxy(['open', 'mixed'], {})],
  ]) {
    assert.deepEqual(wrongWith(samplePlace, { type: { kind: 'choice', values } }), ['type_form']);
  }
});

test('settings: the list throws for nothing it is given [FR-P6-002]', () => {
  const hole: unknown[] = [sampleDays];
  hole.length = 2;
  for (const entries of [
    ...[null, undefined, 1, 'text', {}, new Set([sampleDays]), { length: 1, 0: sampleDays }],
    ...[hole, new Array(4_000_000_000), trapped([sampleDays]), revoked([])],
    Object.defineProperty([sampleDays], 0, failing('0')),
    Object.defineProperty([sampleDays], Symbol.iterator, failing('the iterator')),
  ]) {
    assert.deepEqual(problemsOf(entries), [{ code: 'not_a_list', key: 'list' }]);
  }
  for (const entry of [
    ...[null, undefined, 1, 'text', [], [sampleDays], () => sampleDays],
    ...[trapped({ ...sampleDays }), revoked({}), new Proxy({ ...sampleDays }, {})],
  ]) {
    assert.deepEqual(problemsOf([sampleFixed, entry]), [{ code: 'not_an_entry', key: 'entry 2' }]);
  }
});

test('settings: a problem holds a code and a key, and no value or default [FR-P6-002]', () => {
  const marker = 'marker_of_a_value';
  const problems = problemsOf([
    {
      ...sampleDays,
      ...{ key: marker, default: marker, [marker]: marker },
      type: { kind: 'whole', min: 777_001, max: 777_000 },
    },
    { ...samplePlace, default: marker, module: marker, change: { by: marker } },
    { ...samplePhone, default: marker, unit: marker, weaker: marker },
    { ...sampleDays, default: 777_002 },
    { ...sampleDays, key: `sample.${marker}\n` },
  ]);
  assert.deepEqual(
    problems.map(({ code, key }) => `${key}: ${code}`),
    [
      ...['entry 1: key_form', 'entry 1: range_reversed', 'entry 1: unknown_field'],
      ...['module_form', 'change_form', 'default_outside_type'].map((it) => `sample.place: ${it}`),
      ...['unit_form', 'weaker_form', 'default_outside_type'].map((it) => `sample.phone: ${it}`),
      ...['sample.days: default_outside_type', 'entry 5: key_form'],
    ],
  );
});

test('settings: a list and its entries are held as they were checked [FR-P6-002]', () => {
  const type = { kind: 'choice', values: ['open', 'mixed'] };
  const change = { ...byPermission };
  const given = { ...samplePlace, type, change };
  const entries: unknown[] = [given, sampleDays, samplePhone, sampleFixed];
  const result = settingsCatalogue(entries);
  assert.ok(result.ok);

  entries.length = 0;
  type.values.reverse();
  change.permission = 'another.permission';
  Object.assign(given, { secondPerson: 'never', weaker: 'none', default: 'open' });
  assert.deepEqual(result.settings['sample.place'], {
    ...samplePlace,
    type: { kind: 'choice', values: ['open', 'mixed'] },
    practiceMayOverride: false,
  });
  assert.equal(Object.keys(result.settings).length, 4);

  const held = Object.values(result.settings).flatMap((setting) => [
    ...[setting, setting.type, setting.change],
    ...(setting.type.kind === 'choice' ? [setting.type.values] : []),
  ]);
  const refused = settingsCatalogue([null]);
  assert.ok(!refused.ok);
  const entry = {
    ...samplePlace,
    type: { kind: 'choice' as const, values: ['open', 'mixed'] },
    change: { by: 'release' as const },
  };
  assert.equal(defineSetting(entry), entry);
  for (const part of [
    ...[result, result.settings, ...held],
    ...[refused, refused.problems, refused.problems[0]],
    ...[entry, entry.type, entry.type.values, entry.change],
    ...[modules, levels, units, secondPersons, weakerDirections],
  ]) {
    assert.ok(Object.isFrozen(part));
  }
});

test('settings: a list finds each setting by its key, and nothing else [FR-P6-002]', () => {
  const result = settingsCatalogue(samples);
  assert.ok(result.ok);
  for (const { key } of samples) {
    assert.equal(result.find(key)?.key, key);
    assert.equal(result.find(key), result.settings[key]);
  }
  for (const key of ['sample.other', 'toString', '__proto__', 'constructor', '']) {
    assert.equal(result.find(key), undefined);
  }
});

test('settings: the package exports the list, the judgements and the closed lists', () => {
  assert.deepEqual(Object.keys(exported).sort(), [
    ...['defineSetting', 'levels', 'modules', 'productSettings', 'read', 'secondPersonNeeded'],
    ...['secondPersons', 'settingsCatalogue', 'stored', 'units', 'weakens', 'weakerDirections'],
  ]);
});
