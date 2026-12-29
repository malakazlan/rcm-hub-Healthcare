import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  emailTemplate,
  inAppTemplate,
  noticeCatalogue,
  NoticeKindsRefused,
  TemplateRefused,
  type NoticeKind,
  type Reader,
} from './index.ts';
import { singleUseLinkKinds } from './catalogue.ts';

const inApp = inAppTemplate({ title: 'A title', line: 'A line.' });
const emailTo = (reader: Reader) =>
  emailTemplate({ reader, subject: 'A subject', text: 'A text.' });
const oneUse = (reader: Reader) =>
  emailTemplate({ reader, subject: 'A subject', text: 'Open {link}', singleUseLink: true });

/** To the administrators, who are users, and to the owner contacts, who need not be. */
const both: NoticeKind = {
  code: 'NT-900',
  name: 'A kind of the tests',
  milestone: 1,
  rules: [
    { to: [{ who: 'firm_administrators' }], chain: 'CH-6' },
    { to: [{ who: 'owner_contacts', only: 'overdue' }], chain: null },
  ],
  channels: ['in_app', 'email'],
  sent: ['at_event'],
  class: 'security',
  mayTurnOff: false,
};
const users: NoticeKind = { ...both, rules: [{ to: [{ who: 'lead' }], chain: null }] };
const wording = { inApp, email: emailTo('user'), emailToOutsider: emailTo('outsider') };

test('notices: a kind is ready with its wording, and only then [FR-P5-001]', () => {
  const catalogue = noticeCatalogue([
    { ...both, wording },
    { ...users, code: 'NT-901' },
    { ...users, code: 'NT-902', channels: ['in_app'], class: 'ordinary', wording: { inApp } },
  ]);
  assert.deepEqual(catalogue.wordingOf('NT-900'), wording);
  assert.equal(catalogue.wordingOf('NT-901'), 'not_ready');
  assert.deepEqual(catalogue.wordingOf('NT-902'), { inApp });
  assert.throws(
    () => catalogue.wordingOf('NT-903'),
    new TypeError('no kind of notice has this code'),
  );
});

test('notices: who holds a list changes nothing of the catalogue that was made from it [FR-P5-001]', () => {
  const given = { ...structuredClone(both), wording: { ...wording } };
  const catalogue = noticeCatalogue([given]);
  Object.assign(given, { class: 'ordinary' });
  Object.assign(given.rules[0] ?? {}, { chain: null });
  Object.assign(given.wording, { emailToOutsider: emailTo('user') });
  assert.deepEqual(catalogue.kinds, [{ ...both, wording }]);
  assert.ok(Object.isFrozen(catalogue.kinds[0]?.rules[0]?.to[0]));
  assert.ok(Object.isFrozen(catalogue.wordingOf('NT-900')));
});

test('notices: a catalogue with a wrong entry is not made [FR-P5-001] [SR-P5-04] [SR-P5-16]', () => {
  const without = (attribute: keyof NoticeKind): unknown =>
    Object.fromEntries(Object.entries(both).filter(([name]) => name !== attribute));
  const to = (recipient: unknown): unknown => [{ to: [recipient], chain: null }];
  const lead = { who: 'lead' };

  const broken: [kinds: unknown[], ...words: string[]][] = [
    // Every attribute is there.
    [[without('code')], 'code_wrong'],
    [[without('name')], 'name_wrong'],
    [[without('milestone')], 'milestone_wrong'],
    [[without('rules')], 'rules_wrong'],
    [[without('channels')], 'channels_wrong'],
    [[without('sent')], 'sent_wrong'],
    [[without('class')], 'class_wrong'],
    [[without('mayTurnOff')], 'mayTurnOff_wrong'],
    [[null], 'code_wrong'],
    // And of its list.
    [[{ ...both, code: 'NT-1' }], 'code_wrong'],
    [[{ ...both, name: '' }], 'name_wrong'],
    [[{ ...both, name: 'a'.repeat(121) }], 'name_wrong'],
    [[{ ...both, milestone: 0 }], 'milestone_wrong'],
    [[{ ...both, milestone: 7 }], 'milestone_wrong'],
    [[{ ...both, milestone: 1.5 }], 'milestone_wrong'],
    [[{ ...both, rules: [] }], 'rules_wrong'],
    [[{ ...both, rules: [{ to: [], chain: null }] }], 'rules_wrong'],
    [[{ ...both, rules: [{ to: [lead] }] }], 'rules_wrong'],
    [[{ ...both, rules: [{ to: [lead], chain: 'CH-11' }] }], 'rules_wrong'],
    [[{ ...both, rules: to({ who: 'somebody' }) }], 'rules_wrong'],
    [[{ ...both, rules: to({ who: 'toString' }) }], 'rules_wrong'],
    [[{ ...both, rules: to({ who: 'lead', only: 'sometimes' }) }], 'rules_wrong'],
    [[{ ...both, channels: [] }], 'channels_wrong'],
    [[{ ...both, channels: ['email', 'email'] }], 'channels_wrong'],
    [[{ ...both, channels: ['text_message'] }], 'channels_wrong'],
    [[{ ...both, sent: ['at_noon'] }], 'sent_wrong'],
    [[{ ...both, class: 'S' }], 'class_wrong'],
    [[{ ...both, extra: 1 }], 'extra_attribute'],
    // What does not go together.
    [[{ ...both, mayTurnOff: true }], 'may_not_be_turned_off'],
    [[{ ...both, class: 'urgent', mayTurnOff: true }], 'may_not_be_turned_off'],
    [[{ ...users, channels: ['in_app'] }], 'security_without_email'],
    [[{ ...both, class: 'urgent', channels: ['in_app'] }], 'outsider_without_email'],
    [[both, both], 'code_twice'],
    // Wording for each channel and each sort of reader of the kind, and for no other.
    [[{ ...both, wording: { ...wording, inApp: undefined } }], 'wording_missing'],
    [[{ ...both, wording: { ...wording, email: undefined } }], 'wording_missing'],
    [[{ ...both, wording: { ...wording, emailToOutsider: undefined } }], 'wording_missing'],
    [[{ ...both, wording: {} }], 'wording_missing', 'wording_missing', 'wording_missing'],
    [[{ ...both, wording: null }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, push: inApp } }], 'wording_wrong'],
    [
      [{ ...users, channels: ['email'], wording: { inApp, email: wording.email } }],
      'wording_without_channel',
    ],
    [
      [
        {
          ...users,
          class: 'urgent',
          channels: ['in_app'],
          wording: { inApp, email: wording.email },
        },
      ],
      'wording_without_channel',
    ],
    [[{ ...users, wording }], 'wording_without_reader'],
    // Only a template that was made by its function, and in its own place.
    [[{ ...both, wording: { ...wording, inApp: { ...inApp } } }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, email: { ...wording.email } } }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, inApp: wording.email } }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, email: emailTo('outsider') } }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, emailToOutsider: emailTo('user') } }], 'wording_wrong'],
    [[{ ...both, wording: { ...wording, email: oneUse('user') } }], 'single_use_link_not_allowed'],
    [
      [{ ...both, wording: { ...wording, emailToOutsider: oneUse('outsider') } }],
      'single_use_link_not_allowed',
    ],
  ];
  for (const [index, [kinds, ...words]] of broken.entries()) {
    assert.throws(
      () => noticeCatalogue(kinds),
      (error) => {
        assert.ok(error instanceof NoticeKindsRefused, `case ${String(index)}`);
        assert.deepEqual(
          error.problems.map(({ word }) => word),
          words,
          `case ${String(index)}`,
        );
        return true;
      },
      `case ${String(index)}: ${words.join()}`,
    );
  }

  // Wording for someone who is not a user with a link, or with the name of a user.
  for (const text of ['Open {link}', 'Done by {user}.']) {
    assert.throws(
      () =>
        noticeCatalogue([
          {
            ...both,
            wording: {
              ...wording,
              emailToOutsider: emailTemplate({ reader: 'outsider', subject: 'A subject', text }),
            },
          },
        ]),
      TemplateRefused,
    );
  }
  assert.throws(
    () => noticeCatalogue([both, { ...users, code: 'NT-901', milestone: 9 }]),
    /^NoticeKindsRefused: |kinds of notice refused:\n {2}NT-901: milestone_wrong$/,
  );
});

test('notices: a single-use link is for one kind alone [SR-P5-04]', () => {
  assert.deepEqual(singleUseLinkKinds, ['NT-01']);
  const invitation: NoticeKind = {
    ...both,
    code: 'NT-01',
    rules: [{ to: [{ who: 'requester_or_invited' }], chain: null }],
    channels: ['email'],
  };
  const emailToOutsider = oneUse('outsider');
  const catalogue = noticeCatalogue([{ ...invitation, wording: { emailToOutsider } }]);
  assert.deepEqual(catalogue.wordingOf('NT-01'), { emailToOutsider });
});
