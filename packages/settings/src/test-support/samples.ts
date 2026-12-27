import assert from 'node:assert/strict';
import { defineSetting, settingsCatalogue, type Problem, type Setting } from '../index.ts';

const change = {
  by: 'permission',
  permission: 'sample.settings.manage',
  reauthentication: true,
} as const;

/** Protects something: a lower value is weaker. */
export const sampleDays = defineSetting({
  key: 'sample.days',
  module: 'P6',
  type: { kind: 'whole', min: 1, max: 30 },
  unit: 'days',
  level: 'firm',
  practiceMayOverride: false,
  default: 10,
  change,
  secondPerson: 'to_weaken',
  weaker: 'lower',
});

/**
 * Protects something: the codes stand from the weakest to the strongest, in an order that is
 * neither that of the alphabet nor that of their lengths.
 */
export const samplePlace = defineSetting({
  key: 'sample.place',
  module: 'B11',
  type: { kind: 'choice', values: ['open', 'closed', 'mixed'] },
  level: 'platform',
  default: 'mixed',
  change,
  secondPerson: 'always',
  weaker: 'ordered',
});

/** Protects nothing. */
export const samplePhone = defineSetting({
  key: 'sample.phone',
  module: 'B1',
  type: { kind: 'phone' },
  level: 'practice',
  default: 'none',
  change: { ...change, reauthentication: false },
  secondPerson: 'never',
  weaker: 'none',
});

/** Set by a release alone. */
export const sampleFixed = defineSetting({
  key: 'sample.fixed',
  module: 'P1',
  type: { kind: 'whole', min: 1, max: 9 },
  unit: 'hours',
  level: 'platform',
  default: 7,
  change: { by: 'release' },
  secondPerson: 'never',
  weaker: 'none',
});

/** The problems of a list, which is refused exactly when it has one. */
export function problemsOf(entries: unknown): readonly Problem[] {
  const result = settingsCatalogue(entries as unknown[]);
  if (result.ok) return [];
  assert.deepEqual(Object.keys(result), ['ok', 'problems']);
  assert.ok(result.problems.length > 0);
  for (const problem of result.problems) assert.deepEqual(Object.keys(problem), ['code', 'key']);
  return result.problems;
}

/** The codes of an entry after a change, beside one that is right. */
export function wrongWith(entry: object, changed: object): string[] {
  return problemsOf([{ ...entry, ...changed, key: 'sample.one' }, sampleFixed]).map((problem) => {
    assert.equal(problem.key, 'sample.one');
    return problem.code;
  });
}

/** An entry of a checked list, after a change. */
export function settingOf(entry: object, changed: object = {}): Setting {
  const result = settingsCatalogue([{ ...entry, ...changed }]);
  assert.ok(result.ok);
  const [setting] = Object.values(result.settings);
  assert.ok(setting);
  return setting;
}
