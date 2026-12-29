import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextAttempt } from './retry.ts';
import { hour, minute, noon, second } from './test-support/samples.ts';

const plan = { queuedAt: noon, attemptedAt: noon, attempts: 1, random: 0 };
const justUnderOne = 1 - Number.EPSILON;

test('mail: the waits double from 60 seconds and stay at 2 hours [FR-P5-025]', () => {
  const attemptedAt = noon + hour;
  const waits = (random: number): number[] =>
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
      (attempts) => Number(nextAttempt({ ...plan, attemptedAt, attempts, random })) - attemptedAt,
    );
  assert.deepEqual(
    waits(0),
    [60, 120, 240, 480, 960, 1920, 3840, 7200, 7200].map((each) => each * second),
  );
  // Up to half longer by chance, in whole milliseconds.
  assert.equal(waits(0.5)[0], 75 * second);
  assert.equal(waits(0.1234567)[0], 63_703);
  assert.deepEqual(
    waits(justUnderOne),
    [90, 180, 360, 720, 1440, 2880, 5760, 10_800, 10_800].map((each) => each * second),
  );
});

test('mail: the first attempt waits for nothing', () => {
  assert.equal(nextAttempt({ ...plan, attempts: 0, random: justUnderOne }), noon);
});

test('mail: after a sender that stood still one attempt is due, not many [FR-P5-025]', () => {
  // Tried once at noon; the sender comes back 5 hours later.
  const back = noon + 5 * hour;
  const due = nextAttempt(plan);
  assert.ok(due !== 'over' && due <= back);
  assert.equal(nextAttempt({ ...plan, attempts: 2, attemptedAt: back }), back + 2 * minute);
});

test('mail: no attempt from 24 hours after the mail was queued [FR-P5-025]', () => {
  const late = { ...plan, attempts: 12 };
  const last = noon + 22 * hour;
  assert.equal(nextAttempt({ ...late, attemptedAt: last - 1 }), noon + 24 * hour - 1);
  assert.equal(nextAttempt({ ...late, attemptedAt: last }), 'over');
  assert.equal(nextAttempt({ ...late, attemptedAt: last + 1 }), 'over');
  // The end of a link makes the time shorter, never longer.
  const endsAt = noon + 72 * hour;
  assert.equal(nextAttempt({ ...late, attemptedAt: last, endsAt }), 'over');
});

test('mail: no attempt from the end of the link that the mail carries [FR-P5-047]', () => {
  const next = noon + minute;
  assert.equal(nextAttempt({ ...plan, endsAt: next + 1 }), next);
  assert.equal(nextAttempt({ ...plan, endsAt: next }), 'over');
  assert.equal(nextAttempt({ ...plan, endsAt: next - 1 }), 'over');
  assert.equal(nextAttempt({ ...plan, attempts: 0, endsAt: noon }), 'over');
});

test('mail: a great number of attempts waits no longer than another [FR-P5-025]', () => {
  for (const attempts of [1000, 1024, 1075, 5000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(nextAttempt({ ...plan, attempts }), noon + 2 * hour, String(attempts));
  }
});

test('mail: a plan that is none is refused', () => {
  for (const wrong of [
    { queuedAt: Number.NaN },
    { queuedAt: -Infinity },
    { attemptedAt: noon - 1 },
    { attemptedAt: Number.NaN },
    { attemptedAt: Infinity },
    { attempts: -1 },
    { attempts: 1.5 },
    { random: 1 },
    { random: -0.1 },
    { random: Number.NaN },
    { endsAt: Number.NaN },
  ]) {
    assert.throws(() => nextAttempt({ ...plan, ...wrong }), TypeError, JSON.stringify(wrong));
  }
});
