import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  filler,
  jpeg,
  pdf,
  png,
  program,
  xlsx,
  zip,
  type ZipEntry,
  type ZipOptions,
} from '../test-support/build.ts';
import { checked, inDirectories, readOutput, verdict } from '../test-support/run.ts';
import { check } from './check.ts';
import { Refusal } from './refusal.ts';
import { findData, readDirectory, unpack } from './zip.ts';

const text = 'a,b\nc,d\n';
const packedLength = (bytes: Buffer | undefined): number => bytes?.length ?? 0;
const good: ZipEntry = { name: 'good.csv', data: text };
const verdictOf = (entries: ZipEntry[], options?: ZipOptions): Promise<string> =>
  verdict(zip(entries, options));

test('check: a ZIP of three entries gives three files in the output, each named by its number, and the answer lists them [SR-P4-009]', async () => {
  const [one, two, three] = [pdf(2), png(3, 4), Buffer.from(text)];
  const archive = zip([
    { name: 'letters/', data: '' },
    { name: 'letters/one.pdf', data: one, deflate: true },
    { name: 'two.png', data: two },
    { name: 'three.exe', data: three, deflate: true, descriptor: true },
  ]);
  // A header is of 30 bytes and the name. What a directory has of its own is its header alone.
  const packed = [deflateRawSync(one), two, deflateRawSync(three)];
  const starts = [38 + 45, 38 + 45 + packedLength(packed[0]) + 37];
  starts.push(Number(starts[1]) + two.length + 39);
  const places = ['deflate', 'stored', 'deflate'].map((method, at) => ({
    ...{ method, start: starts[at], packedSize: packedLength(packed[at]) },
  }));
  const { answer, files } = await checked(archive);
  assert.deepEqual(
    places.map(({ start, packedSize }) =>
      archive.subarray(start, Number(start) + packedSize).toString('hex'),
    ),
    packed.map((bytes) => bytes.toString('hex')),
  );
  assert.deepEqual(answer, {
    version: 1,
    outcome: 'accepted',
    kind: 'zip',
    size: archive.length,
    entries: [
      { ...{ number: 1, name: 'letters/one.pdf', size: one.length, kind: 'pdf' }, ...places[0] },
      { ...{ number: 2, name: 'two.png', size: two.length, kind: 'png' }, ...places[1] },
      { ...{ number: 3, name: 'three.exe', size: three.length, kind: 'csv' }, ...places[2] },
    ],
  });
  assert.deepEqual(files, { 'entries/0001': one, 'entries/0002': two, 'entries/0003': three });
});

test('check: a ZIP with a link, with an absolute name and with .. is refused whole and nothing is written [SR-P4-010]', async () => {
  const cases: [ZipEntry, string][] = [
    [{ name: 'link', data: '/etc/passwd', mode: 0o120777 }, 'archive_link'],
    [{ name: '/etc/passwd', data: text }, 'archive_absolute_path'],
    [{ name: '\\x', data: text }, 'archive_absolute_path'],
    [{ name: 'C:\\x', data: text }, 'archive_absolute_path'],
    [{ name: 'c:x', data: text }, 'archive_absolute_path'],
    [{ name: 'a/../b', data: text }, 'archive_path_leaves'],
    [{ name: 'a\\..\\b', data: text }, 'archive_path_leaves'],
    [{ name: '..', data: text }, 'archive_path_leaves'],
    [{ name: '../', data: '' }, 'archive_path_leaves'],
    [{ name: 'a\0b', data: text }, 'archive_path_leaves'],
  ];
  for (const [bad, expected] of cases) {
    const name = JSON.stringify(bad.name);
    // `verdict` says so when a file is left. The bad one last: nothing was written before it.
    assert.equal(await verdictOf([bad]), expected, name);
    assert.equal(await verdictOf([good, good, bad]), expected, name);
  }
  // The whole directory is read before a write: here the first write would fail.
  await inDirectories(async (input, output) => {
    const archive = zip([good, good, { name: '../x', data: text }]);
    writeFileSync(join(input, 'file'), archive);
    writeFileSync(
      join(input, 'request.json'),
      JSON.stringify({ version: 1, declaredSize: archive.length }),
    );
    writeFileSync(join(output, 'entries'), 'in the way');
    await check(input, output);
    const { answer } = readOutput(output);
    assert.equal(answer.outcome === 'refused' && answer.reason, 'archive_path_leaves');
  });
  // Two dots inside a name lead nowhere.
  assert.equal(await verdictOf([{ name: 'a..b/..c', data: text }]), 'accepted zip');
});

test('check: a ZIP holds only what Table 1 accepts, and nothing of a refused one is left [FR-P4-002]', async () => {
  const cases: [ZipEntry, string][] = [
    [{ name: 'a.zip', data: zip([good]) }, 'archive_in_archive'],
    [{ name: 'a.xlsx', data: xlsx() }, 'archive_in_archive'],
    [{ name: 'a.pdf', data: program }, 'not_a_kind'],
    [{ name: 'empty.csv', data: '' }, 'not_a_kind'],
    [{ name: 'a.pdf', data: pdf(1, { trailer: '/Encrypt 5 0 R' }) }, 'password_protected'],
    [{ name: 'a.pdf', data: pdf(2_001), deflate: true }, 'over_pages:pages'],
    [{ name: 'a.png', data: png(10_001, 10_000) }, 'over_megapixels:megapixels'],
    [{ name: 'a.jpg', data: jpeg(1, 1).subarray(0, -2) }, 'broken'],
    [{ name: 'a.csv', data: 'a,b\nc\n' }, 'csv_columns'],
    [{ name: 'a.csv', data: text, flags: 1 }, 'archive_encrypted'],
    [{ name: 'a.csv', data: text, flags: 0x41 }, 'archive_encrypted'],
    [{ name: 'a.csv', data: text, extra: Buffer.from([0x17, 0, 0, 0]) }, 'archive_encrypted'],
  ];
  for (const [bad, expected] of cases) {
    assert.equal(await verdictOf([good, bad]), expected, String(bad.name));
  }
});

test('check: a ZIP whose structure does not agree with itself is refused [SR-P4-007]', async () => {
  const big = Buffer.from(filler(5_000));
  const intoDirectory = { ...good, claimedPacked: 20, claimedSize: 20 };
  const packed = Buffer.concat([deflateRawSync(big), Buffer.from('more')]);
  const withMore = zip([{ ...good, data: packed, method: 8, claimedSize: 5_000, crc: crc32(big) }]);
  const cases: [string, Buffer][] = [
    ['another sum', zip([good, { ...good, crc: 1 }])],
    ['more data than it says', zip([{ ...good, data: big, deflate: true, claimedSize: 4_999 }])],
    ['less data than it says', zip([{ ...good, data: big, deflate: true, claimedSize: 5_001 }])],
    ['a stored entry of another size', zip([{ ...good, claimedSize: 5 }])],
    ['packed data with more after it', withMore],
    ['a way of packing we do not know', zip([{ ...good, method: 12 }])],
    ['packed data that is none', zip([{ ...good, data: Buffer.alloc(9, 0xff), method: 8 }])],
    ['an entry past the end', zip([{ ...good, offset: 1_000_000 }])],
    ['an entry where none is', zip([{ ...good, offset: 3 }])],
    ['a local header of another name', zip([{ ...good, local: { name: 'evil.csv' } }])],
    ['a local header of another size', zip([{ ...good, local: { size: 1 } }])],
    ['a local header of another sum', zip([{ ...good, local: { crc: 1 } }])],
    ['no entry', zip([])],
    ['directories only', zip([{ name: 'a/' }, { name: 'b/' }])],
    ['a directory that holds data', zip([good, { name: 'a/', data: text }])],
    ['a name of 256 bytes', zip([{ name: 'n'.repeat(256), data: text }])],
    ['no name', zip([{ name: '', data: text }])],
    ['more entries than it says', zip([good, good], { count: 1 })],
    ['fewer entries than it says', zip([good], { count: 2 })],
    ['a directory of another length', zip([good], { directoryBytes: 10 })],
    ['a large end of another length', zip([good], { zip64: true, largeEndBytes: 45 })],
    ['two counts', zip([good, good], { zip64: true, small: { count: 1 } })],
    ['two lengths', zip([good], { zip64: true, small: { size: 10 } })],
    ['two starts', zip([good], { zip64: true, small: { start: 1 } })],
    ['local flags of its own', zip([{ ...good, local: { flags: 0x800 } }])],
    ['data that runs into the directory', zip([intoDirectory])],
    ['no end', zip([good]).subarray(0, -1)],
    ['no directory', Buffer.from('PK\u0003\u0004 and nothing')],
    ['a broken extra field', zip([{ ...good, extra: Buffer.from([9, 9, 200, 0, 1]) }])],
  ];
  for (const [name, bytes] of cases) assert.equal(await verdict(bytes), 'broken', name);

  // Its sum is wrong as well: it is refused for where it ends, before a byte is unpacked.
  const bytes = zip([intoDirectory]);
  const { entries, start } = readDirectory(bytes);
  assert.throws(() => findData(bytes, entries, start), Refusal);
});

test('check: an entry is unpacked no further than the size it claims [FR-P4-003]', async () => {
  const bytes = zip([
    { ...good, data: Buffer.alloc(50_000_000, 'a'), deflate: true, claimedSize: 1_000 },
  ]);
  const { entries, start } = readDirectory(bytes);
  const [entry] = findData(bytes, entries, start);
  assert.ok(entry);
  let unpacked = 0;
  await assert.rejects(async () => {
    for await (const piece of unpack(entry)) unpacked += piece.length;
  }, Refusal);
  assert.equal(unpacked, 0);
});

test('check: the entries of a ZIP do not share their bytes [SR-P4-007]', async () => {
  // Both records of the directory lead to the first entry; the second is unreachable.
  const shared = zip([good, { ...good, offset: 0 }]);
  assert.equal(await verdict(shared), 'broken');
});

test('check: a ZIP with large fields, with a comment and with names that repeat is accepted [SR-P4-009]', async () => {
  const two = [good, { ...good, deflate: true }];
  // A header is of 30 bytes and the 8 of the name, and one with large fields of 20 more.
  for (const [options, header] of [
    [{ zip64: true }, 58],
    [{ comment: 'PK\u0005\u0006 and more' }, 38],
    [{}, 38],
  ] as const) {
    const { answer } = await checked(zip(two, options));
    const entry = { name: 'good.csv', size: 8, kind: 'csv' };
    assert.deepEqual(answer.outcome === 'accepted' && answer.entries, [
      { number: 1, ...entry, method: 'stored', start: header, packedSize: 8 },
      { number: 2, ...entry, method: 'deflate', start: 2 * header + 8, packedSize: 10 },
    ]);
  }
  // A name that is no text of today is kept as the letters of its bytes.
  const old = zip([{ ...good, name: Buffer.from([0x81, 0x2e, 0x63]) }]);
  const { answer } = await checked(old);
  assert.equal(answer.outcome === 'accepted' && answer.entries?.[0]?.name, '\u0081.c');
});

test('check: an answer of 1,000 entries with the longest names is within its bound [SR-P4-009]', async () => {
  const many = (name: Buffer): Buffer =>
    zip(Array.from({ length: 1_000 }, () => ({ name, data: 'a,b' })));
  // A letter of today, one of an older alphabet, and two that an answer writes longer.
  for (const [byte, letter] of [
    [0x6e, 'n'],
    [0xe9, 'é'],
    [0x22, '"'],
    [0x01, '\u0001'],
  ] as const) {
    const { answer, files } = await checked(many(Buffer.alloc(255, byte)));
    const entries = answer.outcome === 'accepted' ? (answer.entries ?? []) : [];
    assert.equal(entries.length, 1_000);
    assert.ok(entries.every(({ name }) => name === letter.repeat(255)));
    assert.equal(Object.keys(files).length, 1_000);
    assert.deepEqual(files['entries/1000'], Buffer.from('a,b'));
  }
});
