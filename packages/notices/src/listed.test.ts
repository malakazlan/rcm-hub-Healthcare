import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  emailTemplate,
  inAppTemplate,
  listedWords,
  noticeCatalogue,
  notices,
  type NoticeKind,
} from './index.ts';

/** Written by hand: a change of the line is an edit here. */
const neutral = { title: 'A notice', line: 'The words of this notice are not available.' };
const held = { count: 3, date: '2027-03-09' };

const kind: NoticeKind = {
  code: 'NT-900',
  name: 'A kind of the tests',
  milestone: 1,
  rules: [{ to: [{ who: 'lead' }], chain: null }],
  channels: ['in_app', 'email'],
  sent: ['at_event'],
  class: 'urgent',
  mayTurnOff: false,
};
const saying = (title: string, line: string) =>
  noticeCatalogue([
    {
      ...kind,
      wording: {
        inApp: inAppTemplate({ title, line }),
        email: emailTemplate({ reader: 'user', subject: 'A subject', text: 'A text.' }),
      },
    },
    { ...kind, code: 'NT-901' },
    // It is told by email alone.
    {
      ...{ ...kind, code: 'NT-902', channels: ['email'] },
      wording: { email: emailTemplate({ reader: 'user', subject: 'A subject', text: 'A text.' }) },
    },
  ]);

test('listed notice: each ready kind has its own words of what a list holds, and never the neutral line [FR-P5-003, LD-230]', () => {
  const ready = notices.kinds.filter(({ code }) => notices.wordingOf(code) !== 'not_ready');
  assert.ok(ready.length >= 3);
  for (const { code } of ready)
    assert.notDeepEqual(listedWords(notices, code, held), neutral, code);
  assert.deepEqual(listedWords(notices, 'NT-09', held), {
    title: 'Access changed',
    line: 'A role or a practice assignment in your firm changed on 2027-03-09.',
  });
});

test('listed notice: a wording takes the values that it has a place for [FR-P5-004, LD-230]', () => {
  const catalogue = saying('{count} came', 'Since {date}, {count} came.');
  assert.deepEqual(listedWords(catalogue, 'NT-900', held), {
    title: '3 came',
    line: 'Since 2027-03-09, 3 came.',
  });
  assert.deepEqual(listedWords(saying('It came', 'It came.'), 'NT-900', held), {
    title: 'It came',
    line: 'It came.',
  });
});

test('listed notice: a kind without its words, one of a newer release and one whose value is lacking get the neutral line, and never an error [LD-230]', () => {
  const catalogue = saying('A title', 'A line.');
  for (const code of ['NT-901', 'NT-902', 'NT-999', '', 'toString', '__proto__']) {
    assert.deepEqual(listedWords(catalogue, code, held), neutral, code);
  }
  const dated = saying('A title', 'On {date}.');
  for (const date of [null, '', '2027-02-30', 'any <text>']) {
    assert.deepEqual(listedWords(dated, 'NT-900', { count: 1, date }), neutral, String(date));
  }
  const counted = saying('{count} came', 'A line.');
  assert.deepEqual(listedWords(counted, 'NT-900', { count: 10_000, date: null }), neutral);
  // No list holds the name of a practice.
  assert.deepEqual(listedWords(saying('At {practice}', 'A line.'), 'NT-900', held), neutral);
});
