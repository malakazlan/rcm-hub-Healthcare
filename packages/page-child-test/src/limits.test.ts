import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import type { PageToDraw, Request } from '@rcm/page-child-contract';
import { pdf, png, slowPage, stream, tiff, verdict, withPageChild } from './index.ts';

const draw = (kind: 'pdf' | 'png' | 'tiff', own: Partial<PageToDraw> = {}): Request => ({
  version: 1,
  mode: 'draw',
  kind,
  pages: [{ number: 1, turn: 0, tilt: 0, ...own }],
});
const mebibyte = 1024 ** 2;
/** 10,000 by 10,000 points when it is drawn. */
const box = '0 0 3600 3600';

test('python child: a page of 100 megapixels is drawn within the memory of a run, of each kind, also when it is tilted [FR-P4-003] [SR-P4-005]', () =>
  withPageChild(async ({ ask }) => {
    const side = 10_000;
    const large = pdf({ pages: [{ box }] });
    const cases: [Buffer, Request][] = [
      [large, draw('pdf')],
      [large, draw('pdf', { turn: 90, tilt: 2.5 })],
      [
        tiff([{ width: side, height: side, data: Buffer.alloc((side / 8) * side, 0xff) }]),
        draw('tiff', { turn: 90, tilt: 2.5 }),
      ],
    ];
    for (const [bytes, request] of cases) {
      const outcome = await ask(bytes, request);
      assert.equal(verdict(outcome), 'drawn 1');
      const points = outcome.ok ? outcome.answer.pictures[0]?.points : undefined;
      assert.equal(points?.length, 300_000_000);
      assert.ok(points.every((value) => value === 255));
    }
  }));

test('python child: an image in a page that is far larger than the page takes no memory of its size [SR-P4-005]', () =>
  withPageChild(async ({ ask }) => {
    const side = 20_000;
    const image = `/Type/XObject/Subtype/Image/Width ${String(side)}/Height ${String(side)}`;
    const bytes = pdf({
      pages: [
        {
          box: '0 0 72 72',
          content: '72 0 0 72 0 0 cm /I Do',
          more: '/Resources<</XObject<</I 5 0 R>>>>',
        },
      ],
      objects: [
        stream(
          deflateSync(Buffer.alloc((side / 8) * side)),
          `${image}/BitsPerComponent 1/ColorSpace/DeviceGray/Filter/FlateDecode`,
        ),
      ],
    });
    assert.ok(bytes.length < 100_000);
    const outcome = await ask(bytes, draw('pdf'), { memoryBytes: 512 * mebibyte });
    assert.equal(verdict(outcome), 'drawn 1');
    // It is drawn, not left out: the whole page is black.
    assert.ok(outcome.ok && outcome.answer.pictures[0]?.points.every((value) => value === 0));
  }));

test('python child: a page that loops is killed at the time limit, one that allocates is ended at the memory limit, and the partial output is no answer [SR-P4-005] [ST-P4-010]', () =>
  withPageChild(async ({ ask, root }) => {
    const slow = pdf({ pages: [{ box: '0 0 72 72' }, slowPage] });
    const both: Request = {
      version: 1,
      mode: 'draw',
      kind: 'pdf',
      // The first of them is written before the second begins.
      pages: [1, 2].map((number) => ({ number, turn: 0, tilt: 0 })),
    };
    const loops = await ask(slow, both, { seconds: 2 });
    assert.equal(verdict(loops), 'failed: timed_out');
    assert.ok(loops.elapsedMs >= 2_000 && loops.elapsedMs < 4_000, String(loops.elapsedMs));
    assert.deepEqual(readdirSync(root), []);

    const large = pdf({ pages: [{ box: '0 0 72 72' }, { box }] });
    const wide = png({ width: 100_000_000, height: 1, colourType: 0, rows: [[0]] });
    for (const [bytes, request] of [
      [large, both],
      [wide, draw('png')],
    ] as const) {
      const outcome = await ask(bytes, request, { memoryBytes: 256 * mebibyte });
      assert.equal(verdict(outcome), 'failed: memory');
      assert.deepEqual(readdirSync(root), []);
    }
    // A file longer than its bound: the points of the second page.
    const long = await ask(large, both, { outputBytes: mebibyte });
    assert.equal(verdict(long), 'failed: crashed');
    assert.deepEqual(readdirSync(root), []);
  }));
