import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addDays,
  compareDays,
  daysBetween,
  isDay,
  lastDayOfMonth,
  monthOf,
  parseDay,
  weekdayOf,
} from './index.ts';

const day = parseDay;

/**
 * Runs the work in each zone, and shows that the machine's zone was another one each time.
 * Only a zone east of UTC tells a local midnight, which is of the day before there.
 */
function inEveryZone(work: () => void): void {
  const before = process.env.TZ;
  const winter = new Date(Date.UTC(2027, 0, 15));
  const offsets: number[] = [];
  try {
    for (const zone of ['America/New_York', 'Pacific/Honolulu', 'UTC', 'Asia/Tokyo']) {
      process.env.TZ = zone;
      offsets.push(winter.getTimezoneOffset());
      work();
    }
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
  assert.deepEqual(offsets, [300, 600, 0, -540]);
}

const refused = [
  '2027-2-3',
  '2027-02-30',
  '2027-02-29',
  '2100-02-29',
  '2027-04-31',
  '2027-13-01',
  '2027-00-10',
  '2027-01-00',
  '2027-01-15T00:00:00Z',
  '2027-01-15 08:00',
  ' 2027-01-15',
  '2027-01-15\n',
  '20270115',
  '01/15/2027',
  '+002027-01-15',
  '٢٠٢٧-٠١-١٥',
  '',
  // The two days beside the range.
  '1999-12-31',
  '2101-01-01',
];

test('time: a day is read from its one form, inside the range, and from nothing else [NFR-RES-17]', () => {
  inEveryZone(() => {
    for (const text of ['2000-01-01', '2028-02-29', '2027-03-14', '2027-11-07', '2100-12-31']) {
      assert.equal(parseDay(text), text);
      assert.equal(isDay(text), true, text);
    }
    for (const text of refused) {
      assert.throws(() => parseDay(text), RangeError, text);
      assert.equal(isDay(text), false, text);
    }
    for (const value of [undefined, null, 20270115, new Date(0), ['2027-01-15']]) {
      assert.equal(isDay(value), false);
    }
  });
});

test('time: a refusal does not repeat what was given', () => {
  assert.throws(
    () => parseDay('2027-02-30 Marker'),
    (error: Error) => error instanceof RangeError && !/Marker|02-30/.test(error.message),
  );
});

test('time: days are counted by the calendar, across leap days, year ends and clock changes [NFR-RES-17]', () => {
  const cases: [from: string, count: number, to: string][] = [
    ['2027-01-15', 0, '2027-01-15'],
    ['2028-02-28', 1, '2028-02-29'],
    ['2028-02-29', 1, '2028-03-01'],
    ['2028-02-29', 366, '2029-03-01'],
    ['2027-02-28', 1, '2027-03-01'],
    ['2100-02-28', 1, '2100-03-01'],
    ['2027-12-31', 1, '2028-01-01'],
    ['2027-01-01', 365, '2028-01-01'],
    // The days on which clocks change are days as any other.
    ['2027-03-13', 1, '2027-03-14'],
    ['2027-03-14', 1, '2027-03-15'],
    ['2027-03-13', 2, '2027-03-15'],
    ['2027-11-06', 1, '2027-11-07'],
    ['2027-11-07', 1, '2027-11-08'],
    ['2027-03-01', 300, '2027-12-26'],
    // 101 years of 365 days and the 25 leap days of 2000 to 2096, less the first day.
    ['2000-01-01', 36_889, '2100-12-31'],
  ];
  inEveryZone(() => {
    for (const [from, count, to] of cases) {
      assert.equal(addDays(day(from), count), to, `${from} + ${String(count)}`);
      assert.equal(addDays(day(to), -count), from, `${to} - ${String(count)}`);
      assert.equal(daysBetween(day(from), day(to)), count);
      assert.equal(daysBetween(day(to), day(from)), 0 - count);
    }
  });
});

test('time: a count that is not whole, and a day outside the range, are refused', () => {
  for (const count of [0.5, Number.NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => addDays(day('2027-01-15'), count), RangeError, String(count));
  }
  assert.throws(() => addDays(day('2100-12-31'), 1), RangeError);
  assert.throws(() => addDays(day('2000-01-01'), -1), RangeError);
});

test('time: days are compared in their order', () => {
  assert.equal(compareDays(day('2027-12-31'), day('2028-01-01')), -1);
  assert.equal(compareDays(day('2028-01-01'), day('2027-12-31')), 1);
  assert.equal(compareDays(day('2028-02-29'), day('2028-02-29')), 0);
  assert.deepEqual([day('2028-03-01'), day('2027-10-02'), day('2028-02-29')].sort(compareDays), [
    '2027-10-02',
    '2028-02-29',
    '2028-03-01',
  ]);
});

test('time: a week begins on Monday, 1, and ends on Sunday, 7', () => {
  const cases: [day: string, weekday: number][] = [
    ['2027-01-04', 1],
    ['2027-01-05', 2],
    ['2027-01-06', 3],
    ['2027-01-07', 4],
    ['2027-01-08', 5],
    ['2027-01-09', 6],
    ['2027-01-10', 7],
    ['2000-01-01', 6],
    ['2027-03-14', 7],
    ['2027-11-07', 7],
    ['2027-12-31', 5],
    ['2028-02-29', 2],
    ['2100-12-31', 5],
  ];
  inEveryZone(() => {
    for (const [each, weekday] of cases) assert.equal(weekdayOf(day(each)), weekday, each);
  });
});

test('time: the month of a day and the last day of it', () => {
  const cases: [day: string, month: string, last: string][] = [
    ['2027-01-01', '2027-01', '2027-01-31'],
    ['2027-02-01', '2027-02', '2027-02-28'],
    ['2028-02-29', '2028-02', '2028-02-29'],
    ['2028-02-01', '2028-02', '2028-02-29'],
    ['2100-02-10', '2100-02', '2100-02-28'],
    ['2000-02-10', '2000-02', '2000-02-29'],
    ['2027-04-30', '2027-04', '2027-04-30'],
    ['2027-12-05', '2027-12', '2027-12-31'],
    ['2100-12-01', '2100-12', '2100-12-31'],
  ];
  inEveryZone(() => {
    for (const [each, month, last] of cases) {
      assert.equal(monthOf(day(each)), month, each);
      assert.equal(lastDayOfMonth(day(each)), last, each);
    }
  });
});
