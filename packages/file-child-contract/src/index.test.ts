import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CheckAnswer,
  CheckRequest,
  Entry,
  entryFile,
  fileKinds,
  limitOfRefusal,
  limits,
  names,
  refusals,
} from './index.ts';

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

const entry = {
  ...{ number: 1, name: 'a.csv', size: 3, kind: 'csv' },
  ...{ method: 'deflate', start: 35, packedSize: 5 },
};
const accepted = { version: 1, outcome: 'accepted', kind: 'csv', size: 3 };
const zip = { ...accepted, kind: 'zip', entries: [entry] };
const refused = { version: 1, outcome: 'refused', reason: 'broken' };

test('contract: the limits are those of Table 2 [FR-P4-003]', () => {
  assert.deepEqual(
    { ...limits },
    {
      file: 200 * 1024 * 1024, // any file: 200 MB
      pages: 2_000, // PDF or TIFF: 2,000 pages
      megapixels: 100, // image, or one page: 100 megapixels
      archiveEntries: 1_000, // archive: 1,000 entries
      archiveExpanded: 2 * 1024 ** 3, // archive: 2 GB expanded
      archiveRatio: 100, // archive: expansion ratio of 100
      xlsxExpanded: 1024 ** 3, // inside an XLSX: 1 GB
      xlsxRatio: 100, // inside an XLSX: expansion ratio of 100
      answer: 2 * 1024 * 1024, // ours: the bytes of an answer
      entryName: 255, // ours: the bytes of a name inside an archive
    },
  );
  assert.ok(Object.isFrozen(limits));
});

test('contract: the kinds are those Table 1 accepts at this milestone [FR-P4-002]', () => {
  assert.deepEqual([...fileKinds], ['pdf', 'png', 'jpeg', 'tiff', 'csv', 'xlsx', 'zip']);
});

test('contract: a request holds the version and the size and nothing else [SR-P4-004]', () => {
  assert.ok(accepts(CheckRequest, { version: 1, declaredSize: 1 }));
  assert.ok(accepts(CheckRequest, { version: 1, declaredSize: 209_715_200 }));
  for (const wrong of [
    { version: 2, declaredSize: 1 },
    { version: 1, declaredSize: 0 },
    { version: 1, declaredSize: 1.5 },
    { version: 1, declaredSize: 209_715_201 },
    { version: 1, declaredSize: 1, name: 'a.pdf' },
    { version: 1 },
    null,
  ]) {
    assert.ok(!accepts(CheckRequest, wrong), JSON.stringify(wrong));
  }
});

test('contract: an answer with an unknown word, an extra field or too many entries is refused [SR-P4-007]', () => {
  for (const right of [
    accepted,
    zip,
    refused,
    { ...accepted, kind: 'xlsx' },
    { ...accepted, kind: 'pdf', pages: 2_000 },
    { ...accepted, kind: 'png', width: 10_000, height: 10_000 },
    { ...accepted, kind: 'jpeg', width: 1, height: 1 },
    { ...accepted, kind: 'tiff', pages: 2 },
    { ...accepted, kind: 'tiff', pages: 1, width: 5, height: 5 },
    { ...refused, reason: 'over_pages', limit: 'pages' },
  ]) {
    assert.ok(accepts(CheckAnswer, right), JSON.stringify(right));
  }
  const many = Array.from({ length: 1_001 }, (_, at) => ({
    ...{ ...entry, number: at + 1, start: at * entry.packedSize },
  }));
  assert.ok(accepts(CheckAnswer, { ...zip, entries: many.slice(0, 1_000) }));
  for (const wrong of [
    {},
    { ...accepted, outcome: 'passed' },
    { ...accepted, version: 2 },
    { ...accepted, kind: 'x12' },
    { ...accepted, size: 0 },
    { ...accepted, size: 209_715_201 },
    { ...accepted, note: 'x' },
    { ...accepted, reason: 'broken' },
    { ...refused, reason: 'other' },
    { ...refused, note: 'x' },
    { ...refused, limit: 'other' },
    { ...refused, kind: 'pdf' },
    { ...zip, entries: many },
    { ...zip, entries: [{ ...entry, path: '/a' }] },
    { ...zip, entries: [{ ...entry, kind: 'x12' }] },
    // What a kind does not have, or lacks.
    { ...accepted, pages: 1 },
    { ...accepted, entries: [entry] },
    { ...accepted, width: 1, height: 1 },
    { ...accepted, kind: 'pdf' },
    { ...accepted, kind: 'pdf', pages: 0 },
    { ...accepted, kind: 'pdf', pages: 2_001 },
    { ...accepted, kind: 'pdf', pages: 1, width: 1, height: 1 },
    { ...accepted, kind: 'png' },
    { ...accepted, kind: 'png', width: 1 },
    { ...accepted, kind: 'png', width: 10_001, height: 10_000 },
    { ...accepted, kind: 'tiff', pages: 1 },
    { ...accepted, kind: 'tiff', pages: 2, width: 1, height: 1 },
    { ...accepted, kind: 'zip' },
    { ...zip, entries: [] },
    // The numbers are the names of files: each once, in order, from 1.
    { ...zip, entries: [{ ...entry, number: 2 }] },
    { ...zip, entries: [entry, entry] },
    // An archive inside an archive is refused, so no answer tells of one.
    { ...zip, entries: [{ ...entry, kind: 'zip' }] },
    { ...zip, entries: [{ ...entry, kind: 'xlsx' }] },
  ]) {
    assert.ok(!accepts(CheckAnswer, wrong), JSON.stringify(wrong));
  }
});

test('contract: an entry is held to its counts [SR-P4-009]', () => {
  assert.ok(accepts(Entry, { ...entry, name: 'n'.repeat(255), number: 1_000 }));
  for (const wrong of [
    { ...entry, number: 0 },
    { ...entry, number: 1_001 },
    { ...entry, name: '' },
    { ...entry, name: 'n'.repeat(256) },
    { ...entry, size: 0 },
    { ...entry, size: 209_715_201 },
    // Where it stands in the archive, and how it is packed (FR-P4-051).
    { ...entry, method: 'other' },
    { ...entry, method: undefined },
    { ...entry, start: -1 },
    { ...entry, start: 1.5 },
    { ...entry, start: 209_715_201 },
    { ...entry, start: undefined },
    { ...entry, packedSize: 0 },
    { ...entry, packedSize: 209_715_201 },
    { ...entry, packedSize: undefined },
  ]) {
    assert.ok(!accepts(Entry, wrong), JSON.stringify(wrong).slice(0, 80));
  }
});

test('contract: the name of an entry holds no zero byte and no half of a character [SR-P4-004, SR-P4-007]', () => {
  for (const name of ['a\0b.csv', '\0', 'half \ud83d.csv', '\ude00.csv']) {
    assert.ok(!accepts(Entry, { ...entry, name }), JSON.stringify(name));
  }
  assert.ok(accepts(Entry, { ...entry, name: 'whole \ud83d\ude00.csv' }));
});

test('contract: no two entries share a byte of the archive [SR-P4-007, SR-P4-009]', () => {
  const placed = (...places: [start: number, packedSize: number][]) => ({
    ...zip,
    entries: places.map(([start, packedSize], at) => ({
      ...entry,
      ...{ number: at + 1, start, packedSize },
    })),
  });
  // They may follow each other in any order, without a gap.
  assert.ok(accepts(CheckAnswer, placed([35, 5], [40, 5], [10, 25])));
  assert.ok(!accepts(CheckAnswer, placed([35, 5], [39, 5])));
  assert.ok(!accepts(CheckAnswer, placed([39, 5], [35, 5])));
  assert.ok(!accepts(CheckAnswer, placed([35, 5], [35, 5])));
  assert.ok(!accepts(CheckAnswer, placed([10, 50], [20, 5], [60, 1])));
});

test('contract: a refusal over a limit names it [FR-P4-003]', () => {
  assert.deepEqual(limitOfRefusal, {
    over_file_size: 'file',
    over_pages: 'pages',
    over_megapixels: 'megapixels',
    over_archive_entries: 'archiveEntries',
    over_archive_expanded: 'archiveExpanded',
    over_archive_ratio: 'archiveRatio',
    over_xlsx_expanded: 'xlsxExpanded',
    over_xlsx_ratio: 'xlsxRatio',
  });
  assert.deepEqual(
    Object.keys(limitOfRefusal).sort(),
    refusals.filter((reason) => reason.startsWith('over_')).sort(),
  );
  // Without its limit, or with one of another refusal, the answer is no answer.
  for (const wrong of [
    { ...refused, reason: 'over_pages' },
    { ...refused, reason: 'over_pages', limit: 'file' },
    { ...refused, limit: 'file' },
  ]) {
    assert.ok(!accepts(CheckAnswer, wrong), JSON.stringify(wrong));
  }
});

test('contract: the names of the files are words of ours and no name of an entry [SR-P4-010]', () => {
  assert.deepEqual(
    { ...names },
    { input: 'file', request: 'request.json', answer: 'answer.json', entries: 'entries' },
  );
  assert.equal(entryFile(1), 'entries/0001');
  assert.equal(entryFile(1_000), 'entries/1000');
});
