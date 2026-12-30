import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Answer,
  layerFile,
  LayerWords,
  limitOfRefusal,
  limits,
  names,
  pageFile,
  pageKinds,
  refusals,
  Request,
  turns,
} from './index.ts';

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;
const shown = (value: unknown): string => JSON.stringify(value).slice(0, 200);

const survey = { version: 1, mode: 'survey', kind: 'pdf' };
const page = { number: 1, turn: 0, tilt: 0 };
const draw = { version: 1, mode: 'draw', kind: 'pdf', pages: [page] };
const drawingVersion = 'pd1-pdfium8216-pil13.0.0';
const surveyed = {
  version: 1,
  outcome: 'surveyed',
  kind: 'pdf',
  pages: [{ number: 1, width: 1_700, height: 2_200 }],
  drawingVersion,
};
const drawnPage = { number: 1, width: 3, height: 2, channels: 3, bytes: 18 };
const drawn = { version: 1, outcome: 'drawn', pages: [drawnPage], drawingVersion };
const refused = { version: 1, outcome: 'refused', reason: 'broken' };
const layer = { version: 1, mode: 'layer', kind: 'pdf', pages: [page] };
const layered = {
  version: 1,
  outcome: 'layered',
  pages: [{ number: 1, words: 30, bytes: 2_400 }],
  drawingVersion,
};

test('page contract: the limits are those of Table 2 and of one draw request [FR-P4-003] [FR-P4-082]', () => {
  assert.deepEqual(
    { ...limits },
    {
      pages: 2_000, // PDF or TIFF: 2,000 pages
      megapixels: 100, // image, or one page: 100 megapixels
      drawPages: 10, // ours: the pages of one request
      drawMegapixels: 200, // ours: the megapixels of one request
      answer: 131_072, // ours: the bytes of an answer
      pageBytes: 300_000_000, // 100 megapixels in colour
      dpi: 200,
      layerWords: 20_000, // ours: the words of the text layer of one page
      layerBytes: 2_097_152, // ours: the bytes of the file of one page
      layerChars: 200, // ours: the signs of one word
    },
  );
  assert.ok(Object.isFrozen(limits));
  assert.deepEqual([...pageKinds], ['pdf', 'png', 'jpeg', 'tiff']);
  assert.deepEqual([...turns], [0, 90, 180, 270]);
});

test('page contract: a request names pages in rising order, each with a turn and a tilt it can have [FR-P4-082]', () => {
  const many = (count: number): object[] =>
    Array.from({ length: count }, (_, at) => ({ ...page, number: at + 1 }));
  for (const right of [
    survey,
    ...pageKinds.map((kind) => ({ ...survey, kind })),
    draw,
    ...turns.map((turn) => ({ ...draw, pages: [{ ...page, turn }] })),
    ...[45, -45, 2.5, 0.1, 0.3, -44.9].map((tilt) => ({ ...draw, pages: [{ ...page, tilt }] })),
    { ...draw, pages: many(10) },
    { ...draw, pages: [page, { ...page, number: 2_000 }] },
  ]) {
    assert.ok(accepts(Request, right), shown(right));
  }
  for (const wrong of [
    { ...survey, version: 2 },
    { ...survey, kind: 'csv' },
    { ...survey, mode: 'read' },
    { ...survey, name: 'a.pdf' },
    { ...survey, pages: [page] },
    { ...draw, version: 2 },
    { ...draw, name: 'a.pdf' },
    { ...draw, pages: [] },
    { ...draw, pages: many(11) },
    { ...draw, pages: [page, page] },
    { ...draw, pages: [{ ...page, number: 2 }, page] },
    { ...draw, pages: [{ ...page, number: 0 }] },
    { ...draw, pages: [{ ...page, number: 2_001 }] },
    { ...draw, pages: [{ ...page, turn: 45 }] },
    { ...draw, pages: [{ ...page, tilt: 45.05 }] },
    { ...draw, pages: [{ ...page, tilt: 2.55 }] },
    { ...draw, pages: [{ ...page, tilt: 46 }] },
    { ...draw, pages: [{ ...page, tilt: -45.1 }] },
    { ...draw, pages: [{ ...page, mask: [] }] },
    null,
  ]) {
    assert.ok(!accepts(Request, wrong), shown(wrong));
  }
});

test('page contract: an answer with another count, size or length than it may have is refused [SR-P4-007]', () => {
  const pagesOf = (count: number): object[] =>
    Array.from({ length: count }, (_, at) => ({ number: at + 1, width: 10, height: 10 }));
  const large = { number: 1, width: 10_000, height: 10_000, channels: 3, bytes: 300_000_000 };
  for (const right of [
    surveyed,
    { ...surveyed, pages: pagesOf(2_000) },
    { ...surveyed, pages: [{ number: 1, width: 10_000, height: 10_000 }] },
    drawn,
    { ...drawn, pages: [drawnPage, { ...drawnPage, number: 7 }] },
    { ...drawn, pages: [large, { ...large, number: 2 }] },
    refused,
    { ...refused, page: 3 },
    { ...refused, reason: 'page_missing', page: 5 },
    { ...refused, reason: 'over_megapixels', limit: 'megapixels', page: 2_000 },
    { ...refused, reason: 'over_pages', limit: 'pages' },
    { ...refused, reason: 'over_draw_limit', limit: 'drawMegapixels' },
  ]) {
    assert.ok(accepts(Answer, right), shown(right));
  }
  for (const wrong of [
    {},
    { ...surveyed, version: 2 },
    { ...surveyed, outcome: 'seen' },
    { ...surveyed, note: 'x' },
    { ...surveyed, pages: [] },
    { ...surveyed, pages: pagesOf(2_001) },
    { ...surveyed, pages: pagesOf(3).slice(1) },
    { ...surveyed, pages: [{ number: 1, width: 10_001, height: 10_000 }] },
    { ...surveyed, pages: [{ number: 1, width: 0, height: 10 }] },
    { ...surveyed, pages: [{ number: 1, width: 10, height: 10, text: 'x' }] },
    { ...surveyed, drawingVersion: undefined },
    { ...surveyed, drawingVersion: 'pd1-pdfium8216' },
    { ...surveyed, drawingVersion: `pd1-pdfium8216-pil${'1'.repeat(40)}` },
    { ...drawn, note: 'x' },
    { ...drawn, pages: [{ ...drawnPage, bytes: 17 }] },
    { ...drawn, pages: [{ ...drawnPage, bytes: 19 }] },
    { ...drawn, pages: [{ ...drawnPage, channels: 1, bytes: 6 }] },
    { ...drawn, pages: [{ ...drawnPage, path: '/etc' }] },
    { ...drawn, pages: [drawnPage, drawnPage] },
    { ...drawn, pages: [1, 2, 3].map((number) => ({ ...large, number })) },
    { ...drawn, pages: [{ ...large, width: 10_001, bytes: 300_030_000 }] },
    { ...refused, reason: 'other' },
    { ...refused, note: 'x' },
    { ...refused, limit: 'pages' },
    { ...refused, reason: 'over_pages' },
    { ...refused, reason: 'over_pages', limit: 'megapixels' },
    { ...refused, reason: 'over_pages', limit: 'pages', page: 1 },
    { ...refused, reason: 'over_draw_limit', limit: 'drawMegapixels', page: 1 },
    { ...refused, reason: 'password_protected', page: 1 },
    { ...refused, reason: 'kind_mismatch', page: 1 },
    { ...refused, page: 0 },
  ]) {
    assert.ok(!accepts(Answer, wrong), shown(wrong));
  }
});

test('page contract: a request for the text layer names up to ten pages, and its answer the words of each or that it has too many [FR-P4-071] [SR-P4-007]', () => {
  const numbered = (count: number, own: object): object[] =>
    Array.from({ length: count }, (_, at) => ({ ...own, number: at + 1 }));
  const second = { number: 2, outcome: 'over_limit' };
  for (const right of [
    layer,
    { ...layer, kind: 'png' }, // which the child refuses
    { ...layer, pages: [{ number: 7, turn: 270, tilt: -2.5 }] },
    { ...layer, pages: numbered(10, page) },
  ]) {
    assert.ok(accepts(Request, right), shown(right));
  }
  for (const wrong of [
    { ...layer, version: 2 },
    { ...layer, kind: 'csv' },
    { ...layer, dpi: 200 },
    { ...layer, pages: [] },
    { ...layer, pages: numbered(11, page) },
    { ...layer, pages: [page, page] },
    { ...layer, pages: [{ number: 1, turn: 0 }] },
  ]) {
    assert.ok(!accepts(Request, wrong), shown(wrong));
  }
  for (const right of [
    layered,
    { ...layered, pages: [{ number: 1, words: 0, bytes: 24 }, second] },
    { ...layered, pages: [{ number: 1, words: 20_000, bytes: 2_097_152 }] },
    { ...layered, pages: numbered(10, { outcome: 'over_limit' }) },
  ]) {
    assert.ok(accepts(Answer, right), shown(right));
  }
  for (const wrong of [
    { ...layered, version: 2 },
    { ...layered, drawingVersion: undefined },
    { ...layered, pages: [] },
    { ...layered, pages: numbered(11, { outcome: 'over_limit' }) },
    { ...layered, pages: [second, second] },
    { ...layered, pages: [{ number: 1, words: 20_001, bytes: 2_400 }] },
    { ...layered, pages: [{ number: 1, words: 30, bytes: 2_097_153 }] },
    { ...layered, pages: [{ number: 1, words: 30, bytes: 0 }] },
    { ...layered, pages: [{ number: 1, words: 30 }] },
    { ...layered, pages: [{ number: 1, words: 30, bytes: 2_400, text: 'x' }] },
    { ...layered, pages: [{ number: 1, words: 30, bytes: 2_400, outcome: 'over_limit' }] },
    { ...layered, pages: [{ number: 1, outcome: 'broken' }] },
  ]) {
    assert.ok(!accepts(Answer, wrong), shown(wrong));
  }
});

test('page contract: the file of a text layer holds up to 20,000 words of up to 200 signs, each with a box [SR-P4-007]', () => {
  const box = { left: 200, top: 100, width: 60, height: 24 };
  const word = { text: 'BALANCE', box, fontSize: 12 };
  const file = { version: 1, words: [word] };
  for (const right of [
    file,
    { ...file, words: [] },
    { ...file, words: Array(20_000).fill(word) },
    { ...file, words: [{ ...word, text: 'x'.repeat(200) }] },
    { ...file, words: [{ ...word, fontSize: null }] },
    { ...file, words: [{ ...word, fontSize: 7.98 }] },
    { ...file, words: [{ ...word, box: { left: 0, top: 0, width: 1, height: 1 } }] },
  ]) {
    assert.ok(accepts(LayerWords, right), shown(right));
  }
  for (const wrong of [
    { ...file, version: 2 },
    { ...file, note: 'x' },
    { ...file, words: Array(20_001).fill(word) },
    { ...file, words: [{ ...word, text: 'x'.repeat(201) }] },
    { ...file, words: [{ ...word, text: '' }] },
    { ...file, words: [{ ...word, fontSize: -1 }] },
    { ...file, words: [{ text: 'x', box }] },
    { ...file, words: [{ ...word, number: 1 }] },
    { ...file, words: [{ ...word, box: { ...box, left: -1 } }] },
    { ...file, words: [{ ...word, box: { ...box, top: 0.5 } }] },
    { ...file, words: [{ ...word, box: { ...box, width: 0 } }] },
    { ...file, words: [{ ...word, box: { ...box, height: 0 } }] },
    { ...file, words: [{ ...word, box: { ...box, page: 1 } }] },
  ]) {
    assert.ok(!accepts(LayerWords, wrong), shown(wrong));
  }
});

test('page contract: the longest answer is within its bound [SR-P4-007]', () => {
  // The longest line of a page: as many digits as a page within the limit can have.
  const pages = Array.from({ length: 2_000 }, (_, at) => ({
    number: at + 1,
    width: 100_000_000,
    height: 1,
  }));
  const longest = { ...surveyed, kind: 'tiff', pages };
  assert.ok(accepts(Answer, longest));
  const bytes = JSON.stringify(longest).length;
  assert.ok(bytes > 65_536 && bytes <= limits.answer, String(bytes));
});

test('page contract: a refusal over a limit names it [FR-P4-003]', () => {
  assert.deepEqual(limitOfRefusal, {
    over_pages: 'pages',
    over_megapixels: 'megapixels',
    over_draw_limit: 'drawMegapixels',
  });
  assert.deepEqual(
    Object.keys(limitOfRefusal).sort(),
    refusals.filter((reason) => reason.startsWith('over_')).sort(),
  );
});

test('page contract: the names of the files are words of ours [SR-P4-028]', () => {
  assert.deepEqual(
    { ...names },
    { input: 'file', request: 'request.json', answer: 'answer.json', pages: 'pages' },
  );
  assert.equal(pageFile(1), 'pages/0001.raw');
  assert.equal(pageFile(2_000), 'pages/2000.raw');
  assert.equal(layerFile(1), 'pages/0001.layer.json');
  assert.equal(layerFile(2_000), 'pages/2000.layer.json');
});
