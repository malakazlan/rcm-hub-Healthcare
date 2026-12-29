import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  heldAs,
  jpeg,
  pdf,
  pdfOfObjectStream,
  png,
  tiff,
  verdict,
  withPageChild,
  type PdfPage,
  type TiffFrame,
} from './index.ts';

const survey = (kind: 'pdf' | 'png' | 'jpeg' | 'tiff') =>
  ({ version: 1, mode: 'survey', kind }) as const;
const frame: TiffFrame = { width: 8, height: 1, data: Buffer.of(0xff) };
const many = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value);
const page: PdfPage = { box: '0 0 72 72' };
const inPoints = (width: string, height = width): PdfPage => ({ box: `0 0 ${width} ${height}` });

test('page child: a PDF of 2,001 real pages, a TIFF of 2,001 frames and a page that would draw to one point over 100 megapixels are refused with the limit named, and 2,000 and 100 megapixels pass [FR-P4-003]', () =>
  withPageChild(async ({ ask }) => {
    const pages = async (bytes: Buffer, kind: 'pdf' | 'tiff'): Promise<string | number> => {
      const outcome = await ask(bytes, survey(kind));
      const answer = outcome.ok ? outcome.answer.answer : null;
      return answer?.outcome === 'surveyed' ? answer.pages.length : verdict(outcome);
    };
    assert.equal(await pages(pdf({ pages: [page] }), 'pdf'), 1);
    assert.equal(await pages(pdf({ pages: many(2_000, page) }), 'pdf'), 2_000);
    assert.equal(await pages(pdf({ pages: many(2_001, page) }), 'pdf'), 'over_pages pages');
    // The pages are counted, whatever the file says of itself: the first child reads what it
    // says, and this file passes it.
    const lies = pdf({ pages: many(2_001, page), count: 3 });
    assert.equal(await pages(lies, 'pdf'), 'over_pages pages');
    assert.equal(await pages(pdfOfObjectStream(2_001, 3), 'pdf'), 'over_pages pages');
    assert.equal(await pages(pdfOfObjectStream(3, 3), 'pdf'), 3);
    // Nor is one of them drawn.
    const tooMany = pdf({ pages: many(2_001, page) });
    const one = [{ number: 1, turn: 0 as const, tilt: 0 }];
    const drawing = await ask(tooMany, { version: 1, mode: 'draw', kind: 'pdf', pages: one });
    assert.equal(verdict(drawing), 'over_pages pages');
    // Pages that nobody would be shown are no smaller fault than too many.
    assert.equal(await pages(pdf({ pages: many(5, page), count: 3 }), 'pdf'), 'broken');
    assert.equal(await pages(pdfOfObjectStream(5, 3), 'pdf'), 'broken');
    assert.equal(await pages(pdf({ pages: many(3, page), count: 5 }), 'pdf'), 'broken');

    assert.equal(await pages(tiff(many(3, frame)), 'tiff'), 3);
    assert.equal(await pages(tiff(many(2_000, frame)), 'tiff'), 2_000);
    assert.equal(await pages(tiff(many(2_001, frame)), 'tiff'), 'over_pages pages');

    const size = async (...[bytes, kind]: [Buffer, 'pdf' | 'png' | 'tiff']): Promise<string> =>
      verdict(await ask(bytes, survey(kind)));
    // 3,600 points are 50 inches, and 10,000 points of a picture.
    assert.equal(await size(pdf({ pages: [inPoints('3600')] }), 'pdf'), 'surveyed 10000x10000');
    assert.equal(
      await size(pdf({ pages: [page, inPoints('3600.36', '3600')] }), 'pdf'),
      'over_megapixels megapixels 2',
    );
    // Images of one line: 100 megapixels, and one point more.
    const wide = (width: number): Buffer => png({ width, height: 1, colourType: 0, rows: [] });
    assert.equal(await size(wide(100_000_000), 'png'), 'surveyed 100000000x1');
    assert.equal(await size(wide(100_000_001), 'png'), 'over_megapixels megapixels 1');
    const wideFrame = (width: number): Buffer => tiff([frame, { ...frame, width }]);
    assert.equal(await size(wideFrame(100_000_000), 'tiff'), 'surveyed 8x1 100000000x1');
    assert.equal(await size(wideFrame(100_000_001), 'tiff'), 'over_megapixels megapixels 2');
    assert.equal(await size(wide(300_000_000), 'png'), 'over_megapixels megapixels 1');
  }));

test('page child: a survey tells the size of each page as it is drawn at 200 dots per inch, and of an image its own [FR-P4-082]', () =>
  withPageChild(async ({ ask }) => {
    const pdfOf = (...pages: PdfPage[]): Promise<string> =>
      ask(pdf({ pages }), survey('pdf')).then(verdict);
    const letter = inPoints('612', '792');
    assert.equal(
      await pdfOf(letter, inPoints('2592'), inPoints('1'), page),
      'surveyed 1700x2200 7200x7200 3x3 200x200',
    );
    // As it is shown: turned by its own word, and cut to the part that it shows.
    assert.equal(
      await pdfOf({ ...letter, more: '/Rotate 90' }, { ...letter, more: '/CropBox[0 0 72 144]' }),
      'surveyed 2200x1700 200x400',
    );
    // Nothing would be drawn.
    assert.equal(await pdfOf(page, inPoints('0', '72')), 'broken 2');
    assert.equal(await pdfOf(inPoints('0.1', '72')), 'broken 1');

    const image = (...[kind, bytes]: ['png' | 'jpeg' | 'tiff', Buffer]): Promise<string> =>
      ask(bytes, survey(kind)).then(verdict);
    const rows = many(3, [0, 0]);
    assert.equal(
      await image('png', png({ width: 2, height: 3, colourType: 0, rows })),
      'surveyed 2x3',
    );
    const blocks = [many(2, [128, 128, 128])];
    assert.equal(await image('jpeg', jpeg({ blocks })), 'surveyed 16x8');
    // What a camera says of how it was held is no turn of the page.
    assert.equal(await image('jpeg', jpeg({ blocks, segments: [heldAs(6)] })), 'surveyed 16x8');
    assert.equal(
      await image('tiff', tiff([frame, { width: 3, height: 2, bits: 8, data: Buffer.alloc(6) }])),
      'surveyed 8x1 3x2',
    );
    assert.equal(await image('tiff', tiff([frame, { ...frame, height: 0 }])), 'broken 2');
  }));
