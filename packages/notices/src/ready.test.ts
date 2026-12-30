import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDay } from '@rcm/time';
import {
  emailTemplate,
  inAppTemplate,
  noticeCatalogue,
  noticeRenderer,
  notices,
  recipientRules,
  type NoticeKind,
} from './index.ts';

const date = parseDay('2027-03-09');
const link = 'opaque-identifier_0000';
const renderer = noticeRenderer(notices, 'https://app.example.invalid');
const address = `https://app.example.invalid/open#${link}`;

/** Every word that is ready, written here by hand: a change of wording is an edit here. */
const said = {
  'NT-02': {
    title: 'Your sessions were ended',
    line: 'An administrator ended your sessions on 2027-03-09. Sign in again to go on.',
    subject: 'Your sessions were ended',
    text: `An administrator ended your sessions on 2027-03-09. Sign in again to go on: ${address}`,
  },
  'NT-04': {
    title: 'An administrator acted',
    line: 'An administrator made a change to a user of your firm on 2027-03-09.',
    subject: 'An administrator acted in your firm',
    text: `An administrator made a change to a user of your firm on 2027-03-09. Sign in to see it: ${address}`,
  },
  'NT-09': {
    title: 'Access changed',
    line: 'A role or a practice assignment in your firm changed on 2027-03-09.',
    subject: 'Access changed in your firm',
    text: `A role or a practice assignment in your firm changed on 2027-03-09. Sign in to see it: ${address}`,
  },
};

test('notices: the wording of each ready kind, in the application and by email, passes the scan [FR-P5-001] [FR-P5-004] [SR-P5-02]', () => {
  for (const [code, { title, line, subject, text }] of Object.entries(said)) {
    assert.deepEqual(renderer.inApp(code, { date }), { ok: true, title, line }, code);
    assert.deepEqual(
      renderer.email(code, 'user', { date, link }, ['Invented Person']),
      { ok: true, subject, text },
      code,
    );
    // The date alone is asked for: no other value has a place in the words.
    assert.throws(() => renderer.inApp(code, { date, count: 1 }), /count is not used/);
    assert.throws(() => renderer.inApp(code, {}), /date is missing/);
  }
  assert.deepEqual(renderer.inApp('NT-10', { date }), { ok: false, reason: 'not_ready' });
});

test('notices: the rules of the ready kinds are told one line for each recipient [FR-P5-001] [LD-224]', () => {
  const always = { chain: null, only: null };
  assert.deepEqual(recipientRules(notices), [
    { kind: 'NT-02', rule: 1, recipient: 'user', ...always },
    { kind: 'NT-04', rule: 1, recipient: 'other_firm_administrators', ...always },
    { kind: 'NT-09', rule: 1, recipient: 'user', ...always },
    { kind: 'NT-09', rule: 1, recipient: 'other_firm_administrators', ...always },
  ]);

  const kind: NoticeKind = {
    code: 'NT-900',
    name: 'A kind of the tests',
    milestone: 1,
    rules: [
      { to: [{ who: 'lead' }], chain: 'CH-4' },
      { to: [{ who: 'managers' }, { who: 'uploader', only: 'overdue' }], chain: null },
    ],
    channels: ['in_app', 'email'],
    sent: ['at_event'],
    class: 'urgent',
    mayTurnOff: false,
  };
  const wording = {
    inApp: inAppTemplate({ title: 'A title', line: 'A line.' }),
    email: emailTemplate({ reader: 'user', subject: 'A subject', text: 'A text.' }),
  };
  // One that is not ready tells nothing, and what a rule asks beside its recipient is told too.
  assert.deepEqual(
    recipientRules(
      noticeCatalogue([
        { ...kind, wording },
        { ...kind, code: 'NT-901' },
      ]),
    ),
    [
      { kind: 'NT-900', rule: 1, recipient: 'lead', chain: 'CH-4', only: null },
      { kind: 'NT-900', rule: 2, recipient: 'managers', ...always },
      { kind: 'NT-900', rule: 2, recipient: 'uploader', chain: null, only: 'overdue' },
    ],
  );
});
