import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productSettings, settingsCatalogue, weakens } from './index.ts';

const whole = (min: number, max: number): object => ({ kind: 'whole', min, max });
const by = (permission: string, reauthentication: boolean): object => ({
  by: 'permission',
  permission,
  reauthentication,
});
const release = { by: 'release' };

type Row = [
  key: string,
  type: object,
  unit: string | null,
  level: string,
  value: string | number,
  change: object,
  secondPerson: string,
  weaker: string,
];

const phoneRow: Row = [
  'firm.callback_number',
  { kind: 'phone' },
  null,
  'firm',
  'none',
  by('firm.profile.manage', false),
  'never',
  'none',
];
const placeRow: Row = [
  'operator.staff_location',
  { kind: 'choice', values: ['disclosed_offshore', 'us_only'] },
  null,
  'platform',
  'us_only',
  by('op.privileged.manage', true),
  'always',
  'ordered',
];
const firm = by('firm.settings.manage', true);
const firmPlain = by('firm.settings.manage', false);
const grant = by('emergency.access.grant', true);
const declare = by('op.extract.deliver', true);
const verify = by('op.emergency.issue', true);
const days = whole(7, 7);
const [toWeaken, always, never] = ['to_weaken', 'always', 'never'];
const [callHours, checkHours] = ['emergency.access_hours', 'emergency.declaration_confirm_hours'];

/** Table E, part 1, written by hand. */
const table: Row[] = [
  phoneRow,
  ['support.patients_shown_30d', whole(10, 200), 'count', 'firm', 50, firm, toWeaken, 'higher'],
  ['support.grants_7d', whole(1, 7), 'count', 'firm', 3, firm, toWeaken, 'higher'],
  ['support.request_expiry_days', whole(1, 30), 'days', 'firm', 7, firmPlain, never, 'none'],
  [callHours, whole(1, 24), 'hours', 'firm', 24, grant, always, 'higher'],
  placeRow,
  [checkHours, whole(1, 24), 'hours', 'platform', 4, declare, always, 'higher'],
  ['emergency.verification_hours', whole(1, 72), 'hours', 'platform', 24, verify, always, 'higher'],
  ['export.link_days', days, 'days', 'platform', 7, release, never, 'none'],
  ['extract.uncollected_days', days, 'days', 'platform', 7, release, never, 'none'],
  ['owner.authenticator_lock_hours', whole(1, 1), 'hours', 'platform', 1, release, never, 'none'],
];

test("settings: the product's list is Table E, part 1 [FR-P6-170]", () => {
  const result = settingsCatalogue(productSettings);
  assert.ok(result.ok);
  assert.ok(Object.isFrozen(productSettings));
  assert.deepEqual(
    Object.values(result.settings),
    table.map(([key, type, unit, level, value, change, secondPerson, weaker]) => ({
      key,
      module: 'P6',
      type,
      ...(unit === null ? {} : { unit }),
      level,
      practiceMayOverride: key === 'firm.callback_number',
      default: value,
      change,
      secondPerson,
      weaker,
    })),
  );
});

test('settings: people of ours outside the US weaken the protection, and back does not [FR-P6-005]', () => {
  const result = settingsCatalogue(productSettings);
  assert.ok(result.ok);
  const place = result.find('operator.staff_location');
  assert.ok(place);
  assert.equal(weakens(place, 'us_only', 'disclosed_offshore'), true);
  assert.equal(weakens(place, 'disclosed_offshore', 'us_only'), false);
});
