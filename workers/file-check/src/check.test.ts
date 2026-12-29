import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  jpeg,
  objectStream,
  pdf,
  png,
  program,
  tiff,
  x12,
  zip,
  type PdfOptions,
} from '../test-support/build.ts';
import { checked, inDirectories, verdict } from '../test-support/run.ts';
import { check, RequestError } from './check.ts';

const accepted = { version: 1, outcome: 'accepted' };
const csv = Buffer.from('claim,amount\r\nC-1,10.00\r\n"C-2, ""late""\nline",20.00\r\n');

test("check: each kind of Table 1 is known from its bytes, a program renamed .pdf is refused, and the browser's name and type are not read [FR-P4-002]", async () => {
  const pages = pdf(3);
  const cases: [Buffer, object][] = [
    [pages, { kind: 'pdf', pages: 3 }],
    [pdf(1, { crossReferenceStream: true }), { kind: 'pdf', pages: 1 }],
    [png(10, 10), { kind: 'png', width: 10, height: 10 }],
    [jpeg(640, 480), { kind: 'jpeg', width: 640, height: 480 }],
    [jpeg(7, 9, { frame: 0xc2 }), { kind: 'jpeg', width: 7, height: 9 }],
    [tiff([[5, 6]]), { kind: 'tiff', pages: 1, width: 5, height: 6 }],
    [
      tiff([
        [5, 6],
        [7, 8],
      ]),
      { kind: 'tiff', pages: 2 },
    ],
    [
      tiff(
        [
          [5, 6],
          [7, 8],
        ],
        { bigEndian: true },
      ),
      { kind: 'tiff', pages: 2 },
    ],
    [csv, { kind: 'csv' }],
  ];
  for (const [bytes, facts] of cases) {
    const { answer, files } = await checked(bytes);
    assert.deepEqual(answer, { ...accepted, size: bytes.length, ...facts });
    assert.deepEqual(files, {});
  }

  // The child is told a version and a size: there is no name and no type for it to trust.
  // So a program is a program, whatever it was called where it came from.
  assert.equal(await verdict(program), 'not_a_kind');
  assert.equal(await verdict(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)])), 'not_a_kind');
  assert.equal(await verdict(Buffer.alloc(0)), 'not_a_kind');
  assert.equal(await verdict(Buffer.from([0xff, 0xfe, 0x41, 0x00])), 'not_a_kind');
  // XML is text, and no table.
  assert.equal(await verdict(Buffer.from('<?xml version="1.0"?><x/>')), 'not_a_kind');
  assert.equal(await verdict(Buffer.from('\ufeff<?xml ?><x/>')), 'not_a_kind');
  // The first kind of the table is of a later milestone.
  assert.equal(x12.indexOf('~'), 105);
  assert.equal(await verdict(x12), 'kind_not_yet_accepted');
});

test('check: a PDF that is broken or protected is refused [FR-P4-002]', async () => {
  const cases: [Buffer, string][] = [
    [pdf(3, { trailer: '/Encrypt 5 0 R' }), 'password_protected'],
    [pdf(3, { trailer: '/Encrypt << /Filter /Standard >>' }), 'password_protected'],
    // A name may hold its characters as numbers.
    [pdf(3, { trailer: '/#45ncrypt 5 0 R' }), 'password_protected'],
    [pdf(3, { trailer: '/Encrypt 5 0 R', crossReferenceStream: true }), 'password_protected'],
    // The pages of a protected file may be out of sight; that it is protected is said first.
    [pdf(3, { trailer: '/Encrypt 5 0 R', pageTree: false }), 'password_protected'],
    [pdf(3, { end: '' }), 'broken'],
    [pdf(3, { end: `%%EOF${'\n'.repeat(2_100)}` }), 'broken'],
    [pdf(3, { pageTree: false }), 'broken'],
    [pdf(3, { count: 0 }), 'broken'],
    [pdf(3, { count: -1 }), 'broken'],
    [pdf(3, { count: 1.5 }), 'broken'],
    [pdf(3, { count: '7 0 R' }), 'broken'],
    [Buffer.from('%PDF-1.7\n%%EOF\n'), 'broken'],
    [Buffer.from('%PDF-1.7\n'), 'broken'],
    [Buffer.from(pdf(3).toString('latin1').replace('startxref', 'startwhat')), 'broken'],
    [Buffer.from(pdf(3).toString('latin1').replace('trailer', 'nothing')), 'broken'],
    [
      Buffer.from(
        pdf(3)
          .toString('latin1')
          .replace(/startxref\n\d+/, 'startxref\n999999'),
      ),
      'broken',
    ],
    [pdf(3, { objects: `7 0 obj\n${'<<'.repeat(200)}` }), 'broken'],
    [pdf(3, { objects: '7 0 obj\n<< /Length 4 >>\nstream\nabcd\n' }), 'broken'],
  ];
  for (const [bytes, expected] of cases) {
    assert.equal(await verdict(bytes), expected, bytes.toString('latin1').slice(0, 300));
  }
});

test('check: what a stream, a string or a comment of a PDF says is not read as its structure [FR-P4-002]', async () => {
  const lie = '<< /Type /Pages /Count 9 >> trailer << /Encrypt 5 0 R >>';
  for (const objects of [
    `7 0 obj\n<< /Length ${String(lie.length)} >>\nstream\n${lie}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length 8 0 R >>\nstream\r\n${lie}\nendstream\nendobj\n`,
    // Its length covers a word that would end it earlier.
    `7 0 obj\n<< /Length ${String(lie.length + 10)} >>\nstream\nendstream ${lie}\nendstream\nendobj\n`,
    `7 0 obj\n(${lie} \\) ( nested ) ${lie})\nendobj\n`,
    `7 0 obj\n<< /Note (${lie}) /Hex <3c3c> >>\nendobj\n`,
    `% ${lie}\n`,
  ]) {
    const { answer } = await checked(pdf(2, { objects }));
    assert.deepEqual({ ...answer, size: 0 }, { ...accepted, kind: 'pdf', pages: 2, size: 0 });
  }
  // An inner node of the page tree counts its own pages, not those of the file.
  const inner = '7 0 obj\n<< /Type /Pages /Parent 2 0 R /Kids [] /Count 9 >>\nendobj\n';
  const { answer } = await checked(pdf(2, { objects: inner }));
  assert.equal(answer.outcome === 'accepted' && answer.pages, 2);
});

test('check: the pages of a PDF are found in its object streams, and no other stream is unpacked [FR-P4-002]', async () => {
  const mebibyte = 1024 ** 2;
  const padded = (size: number) => ({ pack: (text: string) => deflateSync(text.padEnd(size)) });
  const more = (count: number, size: number): string =>
    objectStream(['<< /Note (x) >>'], padded(size)).repeat(count);
  const cases: [PdfOptions, string][] = [
    [{}, 'pages 3'],
    [{ crossReferenceStream: true }, 'pages 3'],
    [{ objectStream: { dictionary: '/Filter [/FlateDecode]' } }, 'pages 3'],
    [{ objectStream: { pack: (text) => Buffer.from(text), dictionary: '' } }, 'pages 3'],
    [{ count: 2_001 }, 'over_pages'],
    // What is packed is structure like any other; what a string in it says is not.
    [{ objects: objectStream(['(<< /Type /Pages /Count 9 >>)']) }, 'pages 3'],
    [{ objectStream: padded(16 * mebibyte) }, 'pages 3'],
    [{ objectStream: padded(16 * mebibyte + 1) }, 'broken'],
    [{ objects: more(8, 15 * mebibyte) }, 'pages 3'],
    [{ objects: more(9, 15 * mebibyte) }, 'broken'],
    [{ objectStream: { dictionary: '/Filter /LZWDecode' } }, 'broken'],
    [{ objectStream: { dictionary: '/Filter [/ASCIIHexDecode /FlateDecode]' } }, 'broken'],
    [{ objectStream: { dictionary: '/Filter 5 0 R' } }, 'broken'],
    [
      { objectStream: { dictionary: '/Filter /FlateDecode /DecodeParms << /Predictor 12 >>' } },
      'broken',
    ],
    [{ objectStream: { pack: (text) => deflateSync(text).subarray(0, -9) } }, 'broken'],
    [{ objectStream: { pack: () => Buffer.from('no packed data') } }, 'broken'],
    // Of a protected file they are no packed data either, and that it is protected is said.
    [
      { objectStream: { pack: () => Buffer.from('hidden') }, trailer: '/Encrypt 5 0 R' },
      'password_protected',
    ],
    // Packed the same way, and none of our matter.
    [
      {
        objects: `7 0 obj\n<< /Type /Metadata /Filter /FlateDecode /Length 3 >>\nstream\nbad\nendstream\nendobj\n`,
      },
      'pages 3',
    ],
  ];
  for (const [options, expected] of cases) {
    const { answer } = await checked(pdf(3, { objectStream: {}, ...options }));
    const found = answer.outcome === 'accepted' ? `pages ${String(answer.pages)}` : answer.reason;
    assert.equal(found, expected, JSON.stringify(options).slice(0, 200));
  }
  // The tree of the later change counts, wherever each of the two is packed.
  const older = '7 0 obj\n<< /Type /Pages /Kids [] /Count 9 >>\nendobj\n';
  for (const options of [
    { objects: older, objectStream: {} },
    { objects: objectStream(['<< /Type /Pages /Kids [] /Count 9 >>']) },
  ]) {
    const { answer } = await checked(pdf(3, options));
    assert.equal(answer.outcome === 'accepted' && answer.pages, 3);
  }
});

test('check: the count of a PDF that lies about its pages is believed here [FR-P4-003]', async () => {
  // It says 3 and holds 2,001. The child that draws the pages counts them, and refuses then.
  const { answer } = await checked(pdf(2_001, { count: 3 }));
  assert.equal(answer.outcome === 'accepted' && answer.pages, 3);
});

test('check: a file of two kinds is the kind of its first bytes [FR-P4-002]', async () => {
  const archive = zip([{ name: 'a.csv', data: csv }]);
  const both = Buffer.concat([
    Buffer.from('%PDF-1.7\n'),
    archive,
    pdf(1).subarray('%PDF-1.7\n'.length),
  ]);
  assert.equal(await verdict(both), 'accepted pdf');
});

test('check: a broken image is refused [FR-P4-002]', async () => {
  const picture = png(10, 10);
  const photo = jpeg(10, 10);
  const pages = tiff([
    [5, 6],
    [7, 8],
  ]);
  const cases: [string, Buffer][] = [
    ['png without its end', picture.subarray(0, -12)],
    ['png cut in its header', picture.subarray(0, 20)],
    ['png of no width', png(0, 10)],
    ['png whose header has another sum', Buffer.from(picture).fill(9, 29, 30)],
    ['png of its signature only', picture.subarray(0, 8)],
    ['jpeg without its end', photo.subarray(0, -2)],
    ['jpeg cut in its frame', photo.subarray(0, 8)],
    ['jpeg of no height', jpeg(10, 0)],
    ['jpeg of three bytes', photo.subarray(0, 3)],
    ['jpeg without a frame', jpeg(10, 10, { frame: 0xe0 })],
    ['jpeg whose table is no frame', jpeg(10, 10, { frame: 0xc4 })],
    [
      'jpeg whose segment is longer than the file',
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]),
    ],
    ['jpeg whose segment has no length', Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0xff, 0xd9])],
    ['tiff cut in its second page', pages.subarray(0, -6)],
    ['tiff of no page', Buffer.from([0x49, 0x49, 0x2a, 0, 0, 0, 0, 0])],
    ['tiff of four bytes', pages.subarray(0, 4)],
    ['tiff of no width', tiff([[0, 6]])],
    // A page that points at itself, and one that points back.
    ['tiff that loops', tiff([[5, 6]], { last: 8 })],
    [
      'tiff that goes back',
      tiff(
        [
          [5, 6],
          [7, 8],
        ],
        { last: 8 },
      ),
    ],
  ];
  for (const [name, bytes] of cases) assert.equal(await verdict(bytes), 'broken', name);
});

test('check: a JPEG states its size after other segments [FR-P4-002]', async () => {
  // The first holds bytes that look like a frame of another size.
  const lie = Buffer.from([0xff, 0xc0, 0, 11, 8, 0xff, 0xff, 0xff, 0xff, 1, 1, 0x11, 0]);
  const photo = jpeg(30, 20, {
    before: [
      [0xe1, lie],
      [0xdb, Buffer.alloc(65)],
      [0xc4, Buffer.alloc(20)],
    ],
  });
  const { answer } = await checked(photo);
  assert.deepEqual(answer, {
    ...accepted,
    kind: 'jpeg',
    size: photo.length,
    width: 30,
    height: 20,
  });
});

test('check: a CSV is text whose records have one number of fields [FR-P4-002]', async () => {
  const cases: [string | Buffer, string][] = [
    ['a,b\nc,d', 'accepted csv'],
    ['a,b', 'accepted csv'],
    // Other signs may part the fields, and a comma then stands in a number.
    ['a;b\n1,5;2\n', 'accepted csv'],
    ['a\tb\n1,5\t2\n', 'accepted csv'],
    ['a;b\nc\n', 'csv_columns'],
    // One column is a list, and any text would be one.
    ['a', 'csv_columns'],
    ['a\nb\nc\n', 'csv_columns'],
    ['"a,b;c"\n"d,e;f"\n', 'csv_columns'],
    ['\r\n\na,b\nc,d\n', 'accepted csv'],
    ['\n\n', 'broken'],
    ['#!/bin/sh\necho a,b\n', 'not_a_kind'],
    ['\n \n#!/bin/sh\necho a,b\n', 'not_a_kind'],
    ['\ufeff#!/usr/bin/env node\n', 'not_a_kind'],
    ['<html a,b>\n', 'not_a_kind'],
    ['\n  <x>a,b</x>\n', 'not_a_kind'],
    [Buffer.concat([Buffer.from('#!/bin/sh\n'), Buffer.alloc(9_000, 'a'), program]), 'not_a_kind'],
    ['#a,b\nc,d\n', 'accepted csv'],
    ['a,b\n"c\r\n,",d\n', 'accepted csv'],
    ['"a,b\n",c\nd,e\n', 'accepted csv'],
    ['a,\n,b\n', 'accepted csv'],
    ['\ufeffa,b\nc,d\n', 'accepted csv'],
    // The mark at the start is no field, and what follows it is quoted all the same.
    ['\ufeff"a,x",b\nc,d\n', 'accepted csv'],
    ['é,ü\n漢,字\n', 'accepted csv'],
    ['a,b\nc\n', 'csv_columns'],
    ['a,b\nc,d,e', 'csv_columns'],
    ['a,b\n\nc,d\n', 'csv_columns'],
    ['\ufeff', 'broken'],
    ['a,"b\nc,d\n', 'broken'],
    ['a,"b"c\n', 'broken'],
    ['a,b"c\n', 'broken'],
    ['a,b\rc,d\n', 'broken'],
    // Text at the start, and then no more: in another alphabet, and with an empty byte.
    [Buffer.concat([Buffer.alloc(9_000, 'a'), Buffer.from([0xe9, 0x0a])]), 'csv_not_text'],
    [Buffer.concat([Buffer.alloc(9_000, 'a'), Buffer.from([0x00])]), 'csv_not_text'],
    // A letter of two bytes stands across the end of the first 8 KiB.
    [
      Buffer.concat([Buffer.from('a,'), Buffer.alloc(8_189, 'a'), Buffer.from('é\n')]),
      'accepted csv',
    ],
  ];
  for (const [text, expected] of cases) {
    const bytes = Buffer.from(text as string);
    assert.equal(await verdict(bytes), expected, bytes.toString('utf8').slice(0, 40));
  }
});

test('check: a text that begins like an envelope is a CSV when it is none [FR-P4-002]', async () => {
  assert.equal(await verdict(Buffer.from('ISA,b\nc,d\n')), 'accepted csv');
  assert.equal(await verdict(Buffer.from(`ISA,b\n${'c,d\n'.repeat(60)}`)), 'accepted csv');
  assert.equal(await verdict(Buffer.from(`${'ISABELLA'.repeat(20)},b\n`)), 'accepted csv');
});

test('check: a file of another size than the runner says is refused [SR-P4-007]', async () => {
  const { answer } = await checked(csv, csv.length + 1);
  assert.deepEqual(answer, { version: 1, outcome: 'refused', reason: 'broken' });
});

test('check: a request that cannot be read gets no answer [SR-P4-007]', async () => {
  for (const request of [
    null,
    '',
    '{',
    '{}',
    '{"version":1,"declaredSize":0}',
    '{"version":1,"declaredSize":3,"name":"a.pdf"}',
    `{"version":1,"declaredSize":3}${' '.repeat(2_000)}`,
  ]) {
    await inDirectories(async (input, output) => {
      writeFileSync(join(input, 'file'), 'a,b');
      if (request !== null) writeFileSync(join(input, 'request.json'), request);
      await assert.rejects(check(input, output), RequestError);
      assert.throws(() => {
        writeFileSync(join(output, 'answer.json'), '', { flag: 'r+' });
      }, /ENOENT/);
    });
  }
});

test('check: an answer holds no path and nothing of the file but the names of its entries [SR-P4-004]', async () => {
  const secret = Buffer.from('zebra,okapi\n');
  await inDirectories(async (input) => {
    for (const bytes of [
      secret,
      Buffer.concat([secret, Buffer.from('x')]),
      zip([{ name: 'n.csv', data: secret }]),
    ]) {
      const { text } = await checked(bytes);
      assert.doesNotMatch(text, /zebra|okapi/);
      assert.ok(!text.includes(input.split('/').at(-2)?.slice(0, 14) ?? ''));
    }
  });
  const { text } = await checked(zip([{ name: 'n.csv', data: 'a,b\n' }]));
  assert.equal(
    text,
    '{"version":1,"outcome":"accepted","size":112,"kind":"zip",' +
      // After the 30 bytes of its header and the 5 of its name.
      '"entries":[{"number":1,"name":"n.csv","size":4,"kind":"csv",' +
      '"method":"stored","start":35,"packedSize":4}]}',
  );
});
