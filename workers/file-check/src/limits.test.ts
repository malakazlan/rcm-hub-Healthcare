import assert from 'node:assert/strict';
import { openSync, closeSync, ftruncateSync, writeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckRequest } from '@rcm/file-child-contract';
import { jpeg, pdf, png, tiff, zip, type ZipEntry } from '../test-support/build.ts';
import { inDirectories, readOutput, verdict } from '../test-support/run.ts';
import { check } from './check.ts';

const text = 'a,b\nc,d\n';
const zeros = Buffer.alloc(1_000_000, '0');
const page: [number, number] = [1, 1];
const main: ZipEntry[] = [
  { name: '[Content_Types].xml', data: '<x/>' },
  { name: 'xl/workbook.xml', data: '<x/>' },
];

test('check: each limit of Table 2 is refused at one over with its name [FR-P4-003]', async () => {
  const entries = (count: number): Buffer =>
    zip(Array.from({ length: count }, () => ({ name: 'n', data: text })));
  // 100 bytes that say they are more: how much more is the ratio.
  const claims = (size: number): ZipEntry => ({
    name: 'c',
    data: Buffer.alloc(100, 'a'),
    claimedSize: size,
  });
  const cases: [string, Buffer, string][] = [
    ['2,000 pages', pdf(2_000), 'accepted pdf'],
    ['2,001 pages', pdf(2_001), 'over_pages:pages'],
    ['2,000 images', tiff(Array.from({ length: 2_000 }, () => page)), 'accepted tiff'],
    ['2,001 images', tiff(Array.from({ length: 2_001 }, () => page)), 'over_pages:pages'],
    ['100 megapixels', png(10_000, 10_000), 'accepted png'],
    ['a PNG over', png(10_001, 10_000), 'over_megapixels:megapixels'],
    ['a JPEG over', jpeg(10_001, 10_000), 'over_megapixels:megapixels'],
    ['a second page over', tiff([page, [10_001, 10_000]]), 'over_megapixels:megapixels'],
    ['1,000 entries', entries(1_000), 'accepted zip'],
    ['1,001 entries', entries(1_001), 'over_archive_entries:archiveEntries'],
    // What it says is believed only to refuse it: at the limit it goes on, and is a lie.
    ['2 GB', zip([claims(2_147_483_648)]), 'over_archive_ratio:archiveRatio'],
    ['2 GB and 1', zip([claims(2_147_483_649)]), 'over_archive_expanded:archiveExpanded'],
    [
      '2 GB and 1 in large fields',
      zip([claims(2_147_483_649)], { zip64: true }),
      'over_archive_expanded:archiveExpanded',
    ],
    ['ratio 100', zip([claims(10_000)]), 'broken'],
    ['ratio 101', zip([claims(10_100)]), 'over_archive_ratio:archiveRatio'],
    [
      'a real ratio over 100',
      zip([{ name: 'z', data: zeros, deflate: true }]),
      'over_archive_ratio:archiveRatio',
    ],
    ['1 GB in a workbook', zip([...main, claims(1_073_741_816)]), 'over_xlsx_ratio:xlsxRatio'],
    [
      '1 GB and 1 in a workbook',
      zip([...main, claims(1_073_741_817)]),
      'over_xlsx_expanded:xlsxExpanded',
    ],
    ['a ratio of 100 in a workbook', zip([...main, claims(10_792)]), 'broken'],
    ['a ratio over 100 in a workbook', zip([...main, claims(10_793)]), 'over_xlsx_ratio:xlsxRatio'],
    [
      'an entry over the size of a file',
      zip([{ name: 'f', data: Buffer.alloc(2_100_000), claimedSize: 209_715_201 }]),
      'over_file_size:file',
    ],
  ];
  for (const [name, bytes, expected] of cases) assert.equal(await verdict(bytes), expected, name);
});

test('check: a file of 200 MB is read whole, and one of a byte more is refused [FR-P4-003]', async () => {
  // The runner does not get so far: it cannot write a request for such a file.
  const most = 209_715_200;
  assert.ok(CheckRequest.safeParse({ version: 1, declaredSize: most }).success);
  assert.ok(!CheckRequest.safeParse({ version: 1, declaredSize: most + 1 }).success);

  const answerFor = (size: number): Promise<unknown> =>
    inDirectories(async (input, output) => {
      const file = openSync(join(input, 'file'), 'w');
      // Empty but for its two ends: a disk keeps no more of it.
      const parts = pdf(1);
      const start = parts.indexOf('xref');
      const gap = size - parts.length;
      const open = '7 0 obj\n<< /Length 9 0 R >>\nstream\n';
      const close = '\nendstream\nendobj\n';
      const [head, tail] = [parts.subarray(0, start), parts.subarray(start)];
      try {
        ftruncateSync(file, size);
        writeSync(file, head, 0, head.length, 0);
        writeSync(file, open, head.length);
        writeSync(file, close, head.length + gap - close.length);
        writeSync(file, tail, 0, tail.length, head.length + gap);
      } finally {
        closeSync(file);
      }
      writeFileSync(
        join(input, 'request.json'),
        JSON.stringify({ version: 1, declaredSize: Math.min(size, most) }),
      );
      await check(input, output);
      return readOutput(output).answer;
    });

  assert.deepEqual(await answerFor(most), {
    version: 1,
    outcome: 'accepted',
    kind: 'pdf',
    size: most,
    pages: 1,
  });
  assert.deepEqual(await answerFor(most + 1), {
    version: 1,
    outcome: 'refused',
    reason: 'over_file_size',
    limit: 'file',
  });
});
