import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { MARKER, people } from '@rcm/synthetic';
import { parseDay } from '@rcm/time';
import {
  emailTemplate,
  inAppTemplate,
  noticeCatalogue,
  noticeRenderer,
  notices,
  type NoticeKind,
  type NoticeRenderer,
  type ScanRule,
  type Values,
} from './index.ts';
import { reservedPrefix } from './scan.ts';

const address = 'https://app.example.invalid';
const id = 'opaque-identifier_0000';
const date = parseDay('2027-03-09');
const all = { count: 12, date, practice: 'North Clinic', link: id };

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

interface Words {
  title?: string;
  line?: string;
  subject?: string;
  text?: string;
}
function rendererOf(words: Words, setting = address): NoticeRenderer {
  const { title = 'A title', line = 'A line.', subject = 'A subject', text = 'A text.' } = words;
  const wording = {
    inApp: inAppTemplate({ title, line }),
    email: emailTemplate({ reader: 'user', subject, text }),
  };
  return noticeRenderer(noticeCatalogue([{ ...kind, wording }]), setting);
}
const email = (words: Words, values: Values = {}, forbidden: readonly string[] = []) =>
  rendererOf(words).email('NT-900', 'user', values, forbidden);
const inApp = (words: Words, values: Values = {}) => rendererOf(words).inApp('NT-900', values);
const blocked = (rule: ScanRule) => ({ ok: false, reason: 'blocked', rule });

/** Everything of an error that a log or a screen could show. */
const shown = (error: unknown): string => inspect(error, { depth: 9, showHidden: true });
function thrownBy(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  return assert.fail('nothing was thrown');
}

test('notices: each variable renders in the channel that may hold it [FR-P5-004]', () => {
  assert.deepEqual(
    inApp(
      { title: '{count} wait at {practice}', line: 'Since {date}, {count} wait.' },
      { count: 12, date, practice: 'North Clinic' },
    ),
    { ok: true, title: '12 wait at North Clinic', line: 'Since 2027-03-09, 12 wait.' },
  );
  assert.deepEqual(
    email({ subject: '{count} wait at {practice}', text: 'Since {date}.\n{link}\n' }, all),
    {
      ok: true,
      subject: '12 wait at North Clinic',
      text: 'Since 2027-03-09.\nhttps://app.example.invalid/open#opaque-identifier_0000\n',
    },
  );
});

test('notices: the values at their limits are taken [FR-P5-004]', () => {
  for (const count of [0, 9999]) {
    assert.deepEqual(inApp({ line: 'There: {count}' }, { count }), {
      ok: true,
      title: 'A title',
      line: `There: ${String(count)}`,
    });
  }
  for (const practice of ['N', 'n'.repeat(80), "Söderby, Ash & Son's (No. 2) West-End"]) {
    const answer = inApp({ line: '{practice}' }, { practice });
    assert.deepEqual(answer, { ok: true, title: 'A title', line: practice });
  }
  for (const link of ['a'.repeat(22), 'Z9_-'.repeat(16)]) {
    const answer = email({ text: '{link}' }, { link });
    assert.deepEqual(answer, { ok: true, subject: 'A subject', text: `${address}/open#${link}` });
  }
});

test('notices: a wrong value is refused by the name of its variable, and is not repeated [FR-P5-004] [SR-P5-09]', () => {
  const wrong: [name: string, value: unknown][] = [
    ['count', -1],
    ['count', 10_000],
    ['count', 1.5],
    ['count', NaN],
    ['count', '77123'],
    ['date', '2027-3-9'],
    ['date', '2027-02-30'],
    ['date', '03/09/2027'],
    ['date', 20270309],
    ['practice', 'n'.repeat(81)],
    ['practice', 'North <Clinic'],
    ['practice', 'North> Clinic'],
    ['practice', 'North\nClinic'],
    ['practice', 'North {count}'],
    ['practice', 'North/Clinic'],
    ['practice', 'north@clinic'],
    ['practice', ''],
    ['practice', '   '],
    ['practice', 77123],
    ['link', 'opaque.identifier.00000'],
    ['link', 'opaque/identifier/00000'],
    ['link', 'a'.repeat(21)],
    ['link', 'a'.repeat(65)],
    ['link', `${id}\n`],
    ['link', undefined],
    ['count', null],
  ];
  const words = { text: '{count} {date} {practice} {link}' };
  for (const [name, value] of wrong) {
    const error = thrownBy(() => email(words, { ...all, [name]: value }));
    assert.ok(error instanceof TypeError, name);
    assert.ok(error.message.startsWith(`${name} is not `), error.message);
    if (typeof value === 'string' && value.trim() !== '') {
      assert.ok(!shown(error).includes(value), `${name} repeats its value`);
    }
  }
});

test('notices: a missing value and one that no place asks for are refused [FR-P5-004]', () => {
  assert.throws(() => email({ text: '{count}' }), new TypeError('count is missing'));
  assert.throws(() => inApp({ title: '{date}' }), new TypeError('date is missing'));
  assert.throws(
    () => email({ text: '{count}' }, { count: 1, date }),
    new TypeError('date is not used by this wording'),
  );
  // Only the own places of the channel count.
  assert.throws(
    () => inApp({ line: 'Nothing', text: '{count}' }, { count: 1 }),
    new TypeError('count is not used by this wording'),
  );
  const other = { count: 1, Farien: 'x' } as unknown as Values;
  assert.throws(
    () => email({ text: '{count}' }, other),
    new TypeError('a value was given that is no variable'),
  );
});

test('notices: a kind without wording, channel or reader is not rendered [FR-P5-001]', () => {
  const product = noticeRenderer(notices, address);
  assert.deepEqual(product.inApp('NT-05', {}), { ok: false, reason: 'not_ready' });
  assert.deepEqual(product.email('NT-05', 'user', {}, []), { ok: false, reason: 'not_ready' });
  assert.throws(
    () => rendererOf({}).email('NT-900', 'outsider', {}, []),
    new TypeError('this kind has no such wording'),
  );
  const wording = { email: emailTemplate({ reader: 'user', subject: 'A', text: 'B' }) };
  const byEmail = noticeCatalogue([{ ...kind, channels: ['email'], wording }]);
  assert.throws(
    () => noticeRenderer(byEmail, address).inApp('NT-900', {}),
    new TypeError('this kind has no such wording'),
  );
});

test('notices: a link is the address of the application, one path and the identifier [SR-P5-03]', () => {
  const words = { text: '{link}' };
  for (const [setting, start] of [
    ['https://app.example.invalid', 'https://app.example.invalid'],
    ['https://app.example.invalid/', 'https://app.example.invalid'],
    ['https://app.example.invalid:8443', 'https://app.example.invalid:8443'],
  ] as const) {
    assert.deepEqual(rendererOf(words, setting).email('NT-900', 'user', { link: id }, []), {
      ok: true,
      subject: 'A subject',
      text: `${start}/open#${id}`,
    });
  }
  const refused = [
    'http://app.example.invalid',
    'javascript:alert(1)',
    'app.example.invalid',
    'https://',
    'https://someone@app.example.invalid',
    'https://app.example.invalid/path',
    'https://app.example.invalid?query',
    'https://app.example.invalid/?',
    'https://app.example.invalid#part',
    'https://app.example.invalid/#',
    ' https://app.example.invalid',
    'https://APP.example.invalid',
    '',
    null as unknown as string,
  ];
  for (const setting of refused) {
    const error = thrownBy(() => rendererOf(words, setting));
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, 'the address of the application is not https:// and a host alone');
    assert.ok(!setting || setting === 'https://' || !shown(error).includes(setting));
  }
});

test('notices: the reserved start is that of the invented people [NF-P5-04]', () => {
  assert.equal(reservedPrefix, 'ZZSYN');
  assert.equal(reservedPrefix, MARKER);
});

// The seeded set. Every case is made here, of invented people and of the tables below.

const invented = people(12, 12);
const months =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const acute = (word: string): string => word.replace(/[aeiou]/, '$&\u0301');
const fullWidth = (word: string): string =>
  word.replace(/[!-~]/g, (letter) => String.fromCodePoint(letter.charCodeAt(0) + 0xfee0));
const upper = (word: string): string => word.toUpperCase();
const lower = (word: string): string => word.toLowerCase();

interface Leak {
  rule: ScanRule;
  text: string;
  forbidden?: string;
}
const leaks: Leak[] = invented.flatMap((person, index): Leak[] => {
  const digits = person.memberNumber.slice(MARKER.length);
  const [a, b, c] = [digits.slice(0, 3), digits.slice(3, 5), digits.slice(5)];
  const [year = '', month = '', day = ''] = person.birthDate.split('-');
  const [m, d] = [String(Number(month)), String(Number(day))];
  const name = months[Number(month) - 1] ?? '';
  const mailbox = `${lower(person.givenName)}.${lower(person.familyName)}`;
  const { familyName: family } = person;
  const by = (rule: ScanRule, texts: string[]): Leak[] => texts.map((text) => ({ rule, text }));
  return [
    ...by('digit_run', [
      digits,
      `${a}-${b}-${c}`,
      `${a}.${b}.${c}`,
      `${a} ${b} ${c}`,
      `${a}\n${b}\n${c}`,
      `${a} - ${b}\u2013${c}`,
      `(${a}) ${b}-${c}`,
      `+${a}+${b}${c}`,
      `A${digits}B`,
      fullWidth(digits),
      Array.from(digits).join('\u200b'),
    ]),
    ...by('date', [
      `${year}-${month}-${day}`,
      `${m}/${d}/${year}`,
      `${month}/${day}/${year}`,
      `${m}-${d}-${year}`,
      `${name} ${d}, ${year}`,
      upper(`${name} ${d}, ${year}`),
      lower(`${name} ${d} ${year}`),
      `${name.slice(0, 3)}. ${d}, ${year}`,
      `${d} ${name} ${year}`,
      `${d} ${acute(name)} ${year}`,
      `${d}\n${name}\n${year}`,
      `${year}-\n${month}-${day}`,
      fullWidth(`${m}/${d}/${year}`),
    ]),
    ...by('email_address', [
      `${mailbox}@example.invalid`,
      upper(`${mailbox}@example.invalid`),
      `${acute(mailbox)}@example.invalid`,
      `${mailbox}@\nexample.invalid`,
      `<${mailbox}+${String(index)}@example.invalid>`,
    ]),
    ...[
      family,
      upper(family),
      lower(family),
      acute(family),
      fullWidth(family),
      Array.from(family).join('-'),
      Array.from(family).join(' '),
      `${family.slice(0, 3)}\n${family.slice(3)}`,
      `x${lower(family)}y`,
    ].map((text): Leak => ({ rule: 'forbidden_value', text, forbidden: family })),
    // The other way round: the value is written oddly, and the words are plain.
    ...[upper(family), acute(family), fullWidth(family), Array.from(family).join('. ')].map(
      (forbidden): Leak => ({ rule: 'forbidden_value', text: family, forbidden }),
    ),
    ...by('reserved_identifier', [
      `${MARKER}${a}`,
      lower(`${MARKER}${a}`),
      acute(`${lower(MARKER)}${a}`),
      `Z-Z S.Y N ${a}`,
      `ZZ\nSYN${a}`,
      fullWidth(MARKER),
    ]),
  ];
});
// The forms of a phone number.
leaks.push(
  ...['(555) 555-0100', '+1 555 555 0100', '555.555.0100', '+1 (555) 555-0100'].map(
    (text): Leak => ({ rule: 'digit_run', text }),
  ),
);

test('notices: something of a patient in an email blocks it, in at least 300 seeded cases [SR-P5-02] [NF-P5-04]', () => {
  const tried: Record<string, number> = {};
  for (const { rule, text, forbidden } of leaks) {
    const places: Words[] = [
      { text },
      { text: `${text} is here to be read.` },
      { text: `Please look at ${text} today.` },
      { text: `Please look at this: ${text}` },
      ...(text.includes('\n') ? [] : [{ subject: `About ${text}` }]),
    ];
    for (const words of places) {
      const answer = email(words, {}, forbidden === undefined ? [] : ['Unrelated', forbidden]);
      assert.deepEqual(answer, blocked(rule), `${rule}: ${JSON.stringify(words)}`);
      tried[rule] = (tried[rule] ?? 0) + 1;
    }
  }
  // Written by hand: people, by forms, by places; a form with a line break has no subject.
  assert.deepEqual(tried, {
    digit_run: 12 * (11 * 5 - 1) + 4 * 5,
    date: 12 * (13 * 5 - 2),
    email_address: 12 * (5 * 5 - 1),
    forbidden_value: 12 * (13 * 5 - 1),
    reserved_identifier: 12 * (6 * 5 - 1),
  });
});

test('notices: a value that the caller gives is scanned like the words around it [SR-P5-02]', () => {
  const words = { text: 'For {practice}.' };
  const cases: [practice: string, rule: ScanRule][] = [
    ['Clinic 123-45-6789', 'digit_run'],
    ['Clinic 1-15-1980', 'date'],
    ['Clinic May 5, 1980', 'date'],
    ['Clinic Kestrelby', 'forbidden_value'],
    ['Clinic zzsyn 1', 'reserved_identifier'],
  ];
  for (const [practice, rule] of cases) {
    assert.deepEqual(email(words, { practice }, ['Kestrelby']), blocked(rule), practice);
  }
  const link = `${MARKER}-identifier-0000000`.slice(0, 22);
  assert.deepEqual(email({ text: '{link}' }, { link }), blocked('reserved_identifier'));
  // A value goes on from the subject into the text.
  assert.deepEqual(
    email({ subject: 'About Kestr', text: 'elby.' }, {}, ['Kestrelby']),
    blocked('forbidden_value'),
  );
});

test('notices: at least 100 emails with allowed values pass the scan [SR-P5-02]', () => {
  const templates: Words[] = [
    { subject: 'You have {count} notices', text: 'You have {count} notices.\n\n{link}\n' },
    { subject: 'Work waits at {practice}', text: 'Since {date} work waits.\n{link}' },
    { subject: 'Due on {date}', text: 'At {practice}, {count} items are due on {date}.' },
    { text: 'The review of {date} is overdue ({count}). Open the application: {link}' },
    { subject: '{practice}', text: 'As of {date}, {practice} has {count} new items.\n\n{link}\n' },
  ];
  const practices = ['North Clinic', 'Söderby & Son', 'Unit 7 (West)', 'St. Orrin-Vale', 'No. 12'];
  const forbidden = invented.flatMap((person) => [
    person.givenName,
    person.familyName,
    person.birthDate,
    person.memberNumber,
  ]);
  let passed = 0;
  for (const [row, words] of templates.entries()) {
    for (let index = 0; index < 25; index += 1) {
      const values = {
        count: (index * 416 + row) % 10_000,
        date: parseDay(`20${String(26 + (index % 9))}-1${String(index % 3)}-0${String(1 + row)}`),
        practice: practices[index % 5] ?? '',
        link: `opaque_${'kq-w'.repeat(4 + (index % 5))}`,
      };
      const used = Object.entries(values).filter(([name]) =>
        `${words.subject ?? ''}${words.text ?? ''}`.includes(`{${name}}`),
      );
      const answer = email(words, Object.fromEntries(used), forbidden);
      assert.ok(answer.ok, `template ${String(row)}, case ${String(index)}`);
      const rendered = `${answer.subject}\n${answer.text}`;
      assert.ok(used.every(([, value]) => rendered.includes(String(value))));
      passed += 1;
    }
  }
  assert.equal(passed, 125);
});

test('notices: the date of the event passes, and the same date in the words does not [SR-P5-02] [FR-P5-004]', () => {
  assert.deepEqual(email({ text: 'Due {date}, again {date}.' }, { date }), {
    ok: true,
    subject: 'A subject',
    text: 'Due 2027-03-09, again 2027-03-09.',
  });
  for (const text of [
    'Due {date}, that is 2027-03-09.',
    '2027-03-09 is {date}.',
    'Due {date}, that is March 9, 2027.',
    // A date made of the words and of the value.
    'Due 1/15/{date}.',
    'Due May 15, {date}.',
  ]) {
    assert.deepEqual(email({ text }, { date }), blocked('date'), text);
  }
});

test('notices: a count beside a date reads as nine digits, and blocks [SR-P5-02]', () => {
  const values = { count: 1, date };
  assert.deepEqual(email({ text: '{count}{date}' }, values), blocked('digit_run'));
  assert.deepEqual(email({ text: '{count} {date}' }, values), blocked('digit_run'));
  assert.ok(email({ text: '{count} on {date}' }, values).ok);
  // A practice whose name ends with a digit, too: from the subject into the text.
  assert.deepEqual(
    email({ subject: 'For {practice}', text: '{date}' }, { practice: 'No. 2', date }),
    blocked('digit_run'),
  );
  // Eight digits are no run.
  assert.ok(email({ text: 'Reference 1234 5678.' }).ok);
});

test('notices: a forbidden value blocks also inside an ordinary word, or as the name of the practice [SR-P5-02]', () => {
  assert.deepEqual(email({ text: 'The annual review.' }, {}, ['Ann']), blocked('forbidden_value'));
  // Across the blank between two words too.
  assert.deepEqual(email({ text: 'Run it.' }, {}, ['nit']), blocked('forbidden_value'));
  assert.deepEqual(
    email({ text: 'For {practice}.' }, { practice: 'North Clinic' }, ['north clinic']),
    blocked('forbidden_value'),
  );
  // Look-alikes of the compatibility forms are folded: ligatures, mathematical letters, eszett.
  for (const [text, value] of [
    ['Office', 'O\ufb03ce'],
    ['Kestrelby', '\u{1d40a}\u{1d41e}\u{1d42c}\u{1d42d}relby'],
    ['Strasse', 'Straße'],
    ['Unit 777', '\u2077\u2077\u2077'],
  ] as const) {
    assert.deepEqual(email({ text }, {}, [value]), blocked('forbidden_value'), value);
  }
});

test('notices: a list of forbidden values that cannot be searched for is refused [SR-P5-02]', () => {
  assert.ok(email({}, {}, []).ok);
  assert.ok(email({}, {}, Array<string>(200).fill('Kestrelby')).ok);
  assert.ok(email({}, {}, ['q'.repeat(200)]).ok);
  const refused: unknown[] = [
    null,
    'Kestrelby',
    Array<string>(201).fill('Kestrelby'),
    ['q'.repeat(201)],
    ['Qz'],
    [''],
    // Three characters, of which fewer are left to search for.
    ['Q-z'],
    ['---'],
    [77123],
    [undefined],
  ];
  for (const forbidden of refused) {
    const error = thrownBy(() => email({}, {}, forbidden as string[]));
    assert.ok(error instanceof TypeError);
    assert.equal(
      error.message,
      'the forbidden values are not a list of at most 200 texts of 3 to 200 characters',
    );
    assert.ok(!/Kestrelby|qqq|Q-?z|77123/.test(shown(error)));
  }
});

test('notices: no answer and no error holds what was found [SR-P5-02] [SR-P5-09]', () => {
  for (const { text, forbidden } of leaks) {
    const values = forbidden === undefined ? [] : [forbidden];
    const answer = shown(email({ text }, {}, values));
    assert.ok(!answer.includes(text) && !answer.includes(forbidden ?? text));
  }
  // Refused values, with a leak in each and in the forbidden list.
  const { familyName, memberNumber } = invented[0] ?? assert.fail('no one was invented');
  const errors = [
    thrownBy(() => email({ text: '{count}' }, { count: memberNumber as unknown as number })),
    thrownBy(() => email({ text: '{practice}' }, { practice: `${familyName}@` }, [familyName])),
    thrownBy(() => email({ text: '{link}' }, { link: memberNumber })),
    thrownBy(() => email({}, { [familyName]: 1 }, [familyName])),
    thrownBy(() => email({}, {}, [familyName, memberNumber, 'q'.repeat(201)])),
    thrownBy(() => rendererOf({}).email(familyName, 'user', {}, [memberNumber])),
    thrownBy(() => rendererOf({}, `https://${familyName}@app.example.invalid`)),
  ];
  for (const error of errors) {
    assert.ok(error instanceof TypeError);
    // The stack names the lines of this file and none of its values.
    assert.ok(!shown(error).includes(familyName) && !shown(error).includes(memberNumber));
  }
});

test('notices: the words of an in-app notice stay inside and are not scanned [SR-P5-02]', () => {
  assert.deepEqual(inApp({ line: 'Reference 123456789 of 1/15/1980.' }), {
    ok: true,
    title: 'A title',
    line: 'Reference 123456789 of 1/15/1980.',
  });
});
