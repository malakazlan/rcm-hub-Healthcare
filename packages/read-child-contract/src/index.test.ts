import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Answer, limits, names, proposalKinds, refusals, Request, turns, Words } from './index.ts';

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;
const shown = (value: unknown): string => JSON.stringify(value).slice(0, 200);

const picture = { width: 1_700, height: 2_200, channels: 3, dpi: 200 };
const orient = { version: 1, mode: 'orient', picture };
const read = { version: 1, mode: 'read', picture, detect: true };
const box = { left: 0, top: 0, width: 1, height: 1 };
const word = {
  number: 1,
  text: 'REMIT',
  box,
  confidence: 0.123,
  line: { block: 1, paragraph: 1, line: 1 },
};
const words = { version: 1, words: [word], notRead: [box] };
const readerVersion = 'rd1-tess5.5.4-eng0123abcd-osd89efabcd';
const oriented = { version: 1, outcome: 'oriented', turn: 90, confidence: 4.17, readerVersion };
const unoriented = {
  version: 1,
  outcome: 'unoriented',
  reason: 'too_few_characters',
  readerVersion,
};
const wasRead = {
  version: 1,
  outcome: 'read',
  words: 40,
  meanConfidence: 0.874,
  inkShare: 0.015644,
  readerVersion,
};
const card = { kind: 'card', area: box };
const proposed = { version: 1, outcome: 'proposed', proposals: [card], readerVersion };
const refused = { version: 1, outcome: 'refused', reason: 'engine_failed' };

test('read contract: the limits, the turns and the names are those of the reading of one picture [FR-P4-012] [SR-P4-005]', () => {
  assert.deepEqual(
    { ...limits, dpi: { ...limits.dpi } },
    {
      megapixels: 100,
      words: 20_000,
      wordsBytes: 2_097_152,
      wordChars: 200,
      notRead: 500,
      proposals: 8,
      answer: 16_384,
      dpi: { min: 72, max: 600 },
    },
  );
  assert.ok(Object.isFrozen(limits) && Object.isFrozen(limits.dpi));
  assert.deepEqual([...turns], [0, 90, 180, 270]);
  assert.deepEqual([...proposalKinds], ['cheque', 'card']);
  assert.deepEqual(
    [...refusals],
    ['picture_length', 'over_megapixels', 'over_words', 'engine_failed'],
  );
  assert.deepEqual(
    { ...names },
    { input: 'file', request: 'request.json', answer: 'answer.json', words: 'words.json' },
  );
});

test('read contract: a request names one picture within its bounds, and its mode [SR-P4-003] [SR-P4-005]', () => {
  const sized = (own: object): object => ({ ...read, picture: { ...picture, ...own } });
  for (const right of [
    orient,
    read,
    { ...read, detect: false },
    sized({ dpi: 72 }),
    sized({ dpi: 600 }),
    sized({ width: 1, height: 1 }),
    sized({ width: 100_000_000, height: 1 }),
  ]) {
    assert.ok(accepts(Request, right), shown(right));
  }
  for (const wrong of [
    { ...read, version: 2 },
    { ...read, mode: 'tilt' },
    { ...read, detect: undefined },
    { ...read, detect: 1 },
    { ...read, name: 'a.pdf' },
    { ...orient, version: 2 },
    { ...orient, detect: true },
    sized({ dpi: 71 }),
    sized({ dpi: 601 }),
    sized({ dpi: 96.5 }),
    sized({ channels: 1 }),
    sized({ width: 0 }),
    sized({ height: 1.5 }),
    sized({ width: 100_000_001, height: 1 }),
    sized({ width: 10_001, height: 10_000 }),
    sized({ path: '/etc' }),
    null,
  ]) {
    assert.ok(!accepts(Request, wrong), shown(wrong));
  }
});

test('read contract: a word has a text, a box and a confidence of three decimals, and the numbers run from 1 [FR-P4-012]', () => {
  const holding = (own: object): object => ({ ...words, words: [{ ...word, ...own }] });
  const many = (count: number): object[] =>
    Array.from({ length: count }, (_, at) => ({ ...word, number: at + 1 }));
  for (const right of [
    words,
    { ...words, words: many(20_000) },
    { ...words, words: [], notRead: [] },
    { ...words, notRead: Array(500).fill(box) },
    holding({ text: 'x'.repeat(200) }),
  ]) {
    assert.ok(accepts(Words, right), shown(right));
  }
  // Each thousandth, as the child writes it.
  for (let part = 0; part <= 1_000; part += 1) {
    const confidence = Number((part / 1_000).toFixed(3));
    assert.ok(accepts(Words, holding({ confidence })), String(confidence));
  }
  for (const wrong of [
    { ...words, version: 2 },
    { ...words, page: 1 },
    { ...words, words: many(20_001) },
    { ...words, words: many(3).slice(1) },
    { ...words, words: [word, word] },
    { ...words, words: many(3).reverse() },
    { ...words, notRead: Array(501).fill(box) },
    { ...words, notRead: [{ ...box, height: 0 }] },
    holding({ number: 0 }),
    holding({ text: '' }),
    holding({ text: 'x'.repeat(201) }),
    holding({ confidence: 0.1234 }),
    holding({ confidence: 1.001 }),
    holding({ confidence: -0.001 }),
    holding({ box: { ...box, width: 0 } }),
    holding({ box: { ...box, left: -1 } }),
    holding({ box: { ...box, top: 0.5 } }),
    holding({ line: { block: 0, paragraph: 1, line: 1 } }),
    holding({ doubtful: true }),
  ]) {
    assert.ok(!accepts(Words, wrong), shown(wrong));
  }
});

test('read contract: an answer is one of the closed lists, and none has a place for a text [FR-P4-141] [SR-P4-007] [SR-P4-028]', () => {
  for (const right of [
    oriented,
    ...turns.map((turn) => ({ ...oriented, turn })),
    unoriented,
    wasRead,
    { ...wasRead, words: 0, meanConfidence: null, inkShare: 0 },
    proposed,
    { ...proposed, proposals: Array(8).fill({ ...card, kind: 'cheque' }) },
    ...refusals.map((reason) => ({ ...refused, reason })),
  ]) {
    assert.ok(accepts(Answer, right), shown(right));
  }
  for (const wrong of [
    {},
    ...[oriented, unoriented, wasRead, proposed, refused].flatMap((answer) => [
      { ...answer, version: 2 },
      { ...answer, note: 'x' },
    ]),
    ...[oriented, unoriented, wasRead, proposed].flatMap((answer) => [
      { ...answer, readerVersion: undefined },
      { ...answer, readerVersion: 'rd1-tess5.5.4-eng0123abcd' },
      { ...answer, readerVersion: 'rd1-tess5.5.4-eng0123ABCD-osd89efabcd' },
      // 41 characters.
      { ...answer, readerVersion: 'rd1-tess5.5.4.100-eng0123abcd-osd89efabcd' },
    ]),
    { ...oriented, turn: 45 },
    { ...oriented, turn: 360 },
    { ...oriented, confidence: -1 },
    { ...unoriented, reason: 'other' },
    { ...unoriented, turn: 0 },
    { ...wasRead, words: -1 },
    { ...wasRead, words: 20_001 },
    { ...wasRead, words: 0 },
    { ...wasRead, meanConfidence: null },
    { ...wasRead, meanConfidence: 1.1 },
    { ...wasRead, inkShare: 1.1 },
    { ...wasRead, proposals: [card] },
    { ...proposed, proposals: [] },
    { ...proposed, proposals: Array(9).fill(card) },
    { ...proposed, proposals: [{ ...card, kind: 'other' }] },
    { ...proposed, proposals: [{ ...card, text: '1' }] },
    { ...proposed, words: 3 },
    { ...refused, reason: 'other' },
    { ...refused, limit: 'words' },
  ]) {
    assert.ok(!accepts(Answer, wrong), shown(wrong));
  }
  assert.equal('rd1-tess5.5.4.100-eng0123abcd-osd89efabcd'.length, 41);
});

test('read contract: the longest answer is within its bound [SR-P4-007]', () => {
  const far = 99_999_999;
  const area = { left: far, top: far, width: far, height: far };
  const longest = { ...proposed, proposals: Array(8).fill({ kind: 'cheque', area }) };
  assert.ok(accepts(Answer, longest));
  assert.ok(JSON.stringify(longest).length <= limits.answer);
});
