import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  emailTemplate,
  inAppTemplate,
  TemplateRefused,
  type Reader,
  type TemplateWord,
} from './index.ts';

const inApp = (words: { title?: unknown; line?: unknown }) => (): unknown =>
  inAppTemplate({ title: 'A title', line: 'A line.', ...words } as { title: string; line: string });
const email =
  (words: { reader?: Reader; subject?: unknown; text?: unknown; singleUseLink?: boolean }) =>
  (): unknown =>
    emailTemplate({ reader: 'user', subject: 'A subject', text: 'A text.', ...words } as {
      reader: Reader;
      subject: string;
      text: string;
    });

test('notices: a wording that breaks a rule is refused when it is made [FR-P5-004] [SR-P5-01] [SR-P5-16]', () => {
  const refused: [make: () => unknown, part: string, word: TemplateWord][] = [
    // Only the fixed variables exist.
    [email({ text: 'For {patient}.' }), 'text', 'unknown_variable'],
    [email({ text: 'For {amount}.' }), 'text', 'unknown_variable'],
    [email({ text: 'For {Count}.' }), 'text', 'unknown_variable'],
    [email({ text: 'For { count }.' }), 'text', 'unknown_variable'],
    [email({ text: 'For {toString}.' }), 'text', 'unknown_variable'],
    [email({ text: 'For {}.' }), 'text', 'unknown_variable'],
    [email({ subject: 'For {claim}' }), 'subject', 'unknown_variable'],
    [inApp({ title: 'For {insurer}' }), 'title', 'unknown_variable'],
    [inApp({ line: 'For {document}' }), 'line', 'unknown_variable'],
    [email({ reader: 'outsider', text: 'Done by {user}.' }), 'text', 'unknown_variable'],
    // A brace stands only around a variable.
    [email({ text: 'There are {count' }), 'text', 'brace'],
    [email({ text: 'There are count}' }), 'text', 'brace'],
    [email({ text: 'There are {{count}}' }), 'text', 'brace'],
    [email({ text: 'There are {count}}' }), 'text', 'brace'],
    [inApp({ title: '{' }), 'title', 'brace'],
    // One line stays one line, and a text is plain.
    [email({ subject: 'Two\nlines' }), 'subject', 'control_character'],
    [email({ subject: 'Two\rlines' }), 'subject', 'control_character'],
    [email({ subject: 'Two\u2028lines' }), 'subject', 'control_character'],
    [inApp({ title: 'Two\nlines' }), 'title', 'control_character'],
    [inApp({ line: 'Two\nlines' }), 'line', 'control_character'],
    [email({ text: 'A return\r\nand a line' }), 'text', 'control_character'],
    [email({ text: 'Nothing\0here' }), 'text', 'control_character'],
    // The link stands once, in the text of an email to a user.
    [email({ subject: 'Open {link}' }), 'subject', 'link_not_allowed'],
    [inApp({ line: 'Open {link}' }), 'line', 'link_not_allowed'],
    [inApp({ title: 'Open {link}' }), 'title', 'link_not_allowed'],
    [email({ text: '{link} or {link}' }), 'text', 'link_twice'],
    [email({ reader: 'outsider', text: 'Open {link}' }), 'text', 'link_for_outsider'],
    [email({ singleUseLink: true }), 'text', 'single_use_without_link'],
    [email({ text: 'Go to https://example.invalid' }), 'text', 'address_in_words'],
    [email({ text: 'Go to WWW.example.invalid' }), 'text', 'address_in_words'],
    // Each length, one over.
    [inApp({ title: 'a'.repeat(121) }), 'title', 'too_long'],
    [inApp({ line: 'a'.repeat(301) }), 'line', 'too_long'],
    [email({ subject: 'a'.repeat(201) }), 'subject', 'too_long'],
    [email({ text: 'a'.repeat(10_001) }), 'text', 'too_long'],
    // A variable counts with the longest value it can have.
    [inApp({ title: 'a'.repeat(117) + '{count}' }), 'title', 'too_long'],
    [inApp({ line: 'a'.repeat(291) + '{date}' }), 'line', 'too_long'],
    [email({ subject: 'a'.repeat(121) + '{practice}' }), 'subject', 'too_long'],
    [email({ text: 'a'.repeat(9664) + '{link}' }), 'text', 'too_long'],
    // Nothing is no wording.
    [inApp({ title: '' }), 'title', 'empty'],
    [email({ text: ' \n ' }), 'text', 'empty'],
    [email({ text: undefined }), 'text', 'not_text'],
    [email({ subject: 7 }), 'subject', 'not_text'],
  ];
  for (const [index, [make, part, word]] of refused.entries()) {
    assert.throws(
      make,
      (error) => {
        assert.ok(error instanceof TemplateRefused, `case ${String(index)}`);
        assert.deepEqual([error.part, error.word], [part, word], `case ${String(index)}`);
        // The message names the rule and repeats none of the words.
        assert.equal(error.message, `wording refused: ${part}: ${word}`);
        return true;
      },
      `case ${String(index)}: ${part}, ${word}`,
    );
  }
});

test('notices: a wording at its limits is made [FR-P5-004]', () => {
  const made = [
    inApp({ title: 'a'.repeat(120), line: 'a'.repeat(300) }),
    inApp({ title: 'a'.repeat(116) + '{count}', line: 'a'.repeat(290) + '{date}' }),
    email({ subject: 'a'.repeat(200), text: 'a'.repeat(10_000) }),
    email({ subject: 'a'.repeat(120) + '{practice}', text: 'a'.repeat(9663) + '{link}' }),
    email({ text: 'Two\nlines, {date} and {date}' }),
    email({ reader: 'outsider', text: 'Open {link}', singleUseLink: true }),
  ];
  for (const make of made) assert.ok(Object.isFrozen(make()));
});
