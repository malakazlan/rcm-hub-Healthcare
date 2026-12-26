import assert from 'node:assert/strict';
import { test } from 'node:test';
import { read, secondPersonNeeded, stored, weakens, type Setting } from './index.ts';
import {
  sampleDays,
  sampleFixed,
  samplePhone,
  samplePlace,
  settingOf,
} from './test-support/samples.ts';

const days = (): Setting => settingOf(sampleDays);
const place = (): Setting => settingOf(samplePlace);
const phone = (): Setting => settingOf(samplePhone);
const fixed = (): Setting => settingOf(sampleFixed);
const ranging = (min: number, max: number): Setting =>
  settingOf(sampleDays, { type: { kind: 'whole', min, max }, default: 0 });
/** With no default. */
const bare = (): Setting => settingOf(sampleDays, { default: 'none' });

const taken = (entry: Setting, input: unknown, text: string): void => {
  assert.deepEqual(stored(entry, input), { ok: true, text });
};
const refused = (entry: Setting, reason: string, inputs: unknown[]): void => {
  for (const input of inputs) {
    assert.deepEqual(stored(entry, input), { ok: false, reason }, String(input).slice(0, 40));
  }
};

test('settings: a value outside its type or range is refused [SR-P6-09]', () => {
  for (const number of [1, 7, 30]) {
    taken(days(), number, String(number));
    taken(days(), String(number), String(number));
  }
  refused(days(), 'range', [0, 31, -1, '0', '31', '-7', 2 ** 31, 1e21, '9'.repeat(2000)]);
  refused(days(), 'type', [1.5, NaN, Infinity, -Infinity, 7n, true, null, undefined, [7], {}]);
  refused(days(), 'type', ['1.5', 'NaN', 'seven', '9'.repeat(2001), Object('7'), Object(7)]);

  for (const code of ['open', 'mixed', 'closed']) taken(place(), code, code);
  refused(place(), 'type', ['shut', 'Open', 'OPEN', ' open', 'open\n', '', 'none', 0, null]);
  refused(place(), 'type', [['open'], Object('open')]);

  for (const number of ['+12025550123', '+12025550', '+120255501234567']) {
    taken(phone(), number, number);
  }
  refused(phone(), 'type', ['12025550123', '+1202555', '+1202555012345678', '+1202555O123']);
  refused(phone(), 'type', ['+1 202 555 0123', ' +12025550123', '+12025550123\n', '', 'none']);
  refused(phone(), 'type', ['+12025550123\n+12025550124', 'x\n+12025550123', '++12025550123']);
  refused(phone(), 'type', [
    12025550123,
    null,
    ['+12025550123'],
    '+\u0661\u0662\u0660\u0662'.repeat(3),
  ]);
  refused(phone(), 'type', ['+\u0661\u0662\u0660\u0662\u0665\u0665\u0665\u0660\u0661\u0662']);
});

test('settings: a value has one stored text, and every other spelling is refused [SR-P6-09]', () => {
  refused(days(), 'type', ['07', '7.0', ' 7', '7 ', '+7', '7e0', '', '7\n', '0x7', '\uff17', '7_']);
  // Zero has no sign, as a number or as a text.
  const aroundZero = ranging(-5, 5);
  refused(aroundZero, 'type', [-0, '-0', '+0', '00', '-', '--1', '-01', '- 1']);
  for (const number of [0, -5, 5]) {
    taken(aroundZero, number, String(number));
    taken(aroundZero, String(number), String(number));
  }
  refused(aroundZero, 'range', [-6, 6, '-6', '6']);
  const widest = ranging(-(2 ** 31), 2 ** 31);
  taken(widest, 2 ** 31, '2147483648');
  taken(widest, '-2147483648', '-2147483648');
  refused(widest, 'range', [2 ** 31 + 1, '-2147483649']);
});

test('settings: nobody sets a fixed setting [SR-P6-09]', () => {
  refused(fixed(), 'fixed', [7, '7', 8, 'text', null]);
  assert.equal(read(fixed(), '7'), 7);
  // No one can have stored another value for it, though it is in the range.
  assert.throws(() => read(fixed(), '8'), /sample\.fixed/);
});

test('settings: a stored text is read as its value, or it is a defect to see [SR-P6-09]', () => {
  assert.equal(read(days(), '7'), 7);
  assert.equal(read(ranging(-5, 5), '-5'), -5);
  assert.equal(read(place(), 'closed'), 'closed');
  assert.equal(read(phone(), '+12025550123'), '+12025550123');
  // The stored text of a default is its text.
  assert.equal(read(days(), String(days().default)), 10);
  assert.equal(read(place(), String(place().default)), 'mixed');
  const cases: [Setting, unknown[]][] = [
    [days(), ['0', '31', '07', '7.0', ' 7', '', 'none', 'seven', 7, null]],
    [place(), ['shut', 'Open', '', 'none', null]],
    [phone(), ['12025550123', '', 'none', null]],
  ];
  for (const [entry, texts] of cases) {
    for (const text of texts) {
      assert.throws(() => read(entry, text as string), {
        name: 'Error',
        message: `settings: what is stored for ${entry.key} is not a value of it`,
      });
    }
  }
});

test('settings: weaker is judged against what is in force, the default too [FR-P6-005]', () => {
  const higher = settingOf(sampleDays, { weaker: 'higher' });
  // As numbers: a comparison of the texts puts '10' before '9'.
  for (const [inForce, next, isLower, isHigher] of [
    ['10', '9', true, false],
    ['9', '10', false, true],
    ['10', '10', false, false],
    ['9', '30', false, true],
    ['30', '9', true, false],
    ['1', '2', false, true],
  ] as const) {
    assert.equal(weakens(days(), inForce, next), isLower, `${inForce} to ${next}`);
    assert.equal(weakens(higher, inForce, next), isHigher, `${inForce} to ${next}`);
  }
  assert.equal(weakens(ranging(-5, 5), '-2', '-3'), true);
  assert.equal(weakens(ranging(-5, 5), '-3', '-2'), false);

  const order = ['open', 'mixed', 'closed'];
  for (const [before, inForce] of order.entries()) {
    for (const [after, next] of order.entries()) {
      assert.equal(weakens(place(), inForce, next), after < before, `${inForce} to ${next}`);
    }
  }

  // Nothing is set: the default is in force, and going below it weakens.
  const byDefault = String(days().default);
  assert.equal(weakens(days(), byDefault, '9'), true);
  assert.equal(weakens(days(), byDefault, '11'), false);
  assert.equal(weakens(place(), String(place().default), 'open'), true);
  // A stricter value is set: going back to the default weakens too.
  assert.equal(weakens(days(), '20', byDefault), true);

  // No default and nothing set: the first value weakens nothing.
  assert.equal(weakens(bare(), 'none', '1'), false);
  assert.equal(weakens(bare(), 'none', '30'), false);
  assert.equal(weakens(bare(), '2', '1'), true);

  // A setting that protects nothing.
  assert.equal(weakens(phone(), 'none', '+12025550123'), false);
  assert.equal(weakens(phone(), '+12025550124', '+12025550123'), false);
  const free = settingOf(sampleDays, { weaker: 'none', secondPerson: 'never' });
  assert.equal(weakens(free, '2', '1'), false);
  assert.equal(weakens(free, '1', '2'), false);
});

test('settings: a weakening that cannot be judged throws, and is never a no [FR-P6-005]', () => {
  for (const [entry, inForce, next] of [
    // There is a default, and the caller did not hand it in.
    [days(), 'none', '1'],
    [place(), 'none', 'open'],
    [days(), '31', '1'],
    [days(), '010', '1'],
    [days(), '10', '0'],
    [days(), '10', ' 9'],
    [days(), '10', 'none'],
    [bare(), 'none', '0'],
    [bare(), '2', 'none'],
    [place(), 'shut', 'open'],
    [place(), 'closed', 'shut'],
  ] as const) {
    const message = `settings: what is stored for ${entry.key} is not a value of it`;
    assert.throws(() => weakens(entry, inForce, next), { message }, `${inForce} to ${next}`);
  }
  assert.throws(() => secondPersonNeeded(days(), 'none', '1'), /sample\.days/);
});

test('settings: a second person is needed as the entry says [FR-P6-005]', () => {
  const never = settingOf(sampleDays, { weaker: 'none', secondPerson: 'never' });
  const always = settingOf(sampleDays, { secondPerson: 'always' });
  for (const [inForce, next, isWeaker] of [
    ['10', '9', true],
    ['10', '10', false],
    ['10', '11', false],
  ] as const) {
    assert.equal(secondPersonNeeded(days(), inForce, next), isWeaker);
    assert.equal(secondPersonNeeded(always, inForce, next), true);
    assert.equal(secondPersonNeeded(never, inForce, next), false);
  }
});
