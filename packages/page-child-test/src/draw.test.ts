import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PageKind, PageToDraw } from '@rcm/page-child-contract';
import { png as encoded, rawPictureHash, reduced, type Picture } from '@rcm/picture';
import {
  faxed,
  heldAs,
  jpeg,
  pdf,
  png,
  stream,
  tiff,
  verdict,
  withPageChild,
  type PdfPage,
  type Place,
} from './index.ts';

const page: PageToDraw = { number: 1, turn: 0, tilt: 0 };
const draws = (kind: PageKind, ...pages: Partial<PageToDraw>[]) => ({
  version: 1 as const,
  mode: 'draw' as const,
  kind,
  pages: (pages.length === 0 ? [{}] : pages).map((own) => ({ ...page, ...own })),
});

/** The one picture that is drawn. */
async function drawn(
  ask: Place['ask'],
  kind: PageKind,
  bytes: Buffer,
  own: Partial<PageToDraw> = {},
): Promise<Picture> {
  const outcome = await ask(bytes, draws(kind, own));
  assert.equal(verdict(outcome), 'drawn 1');
  const [picture] = outcome.ok ? outcome.answer.pictures : [];
  assert.ok(picture);
  return picture;
}

const sizeOf = ({ width, height }: Picture): [number, number] => [width, height];
/** Each point as six digits, row by row. */
const points = ({ points: bytes }: Picture): string[] =>
  Buffer.from(bytes).toString('hex').match(/.{6}/g) ?? [];

/** Left, top, right and bottom of the points that are not white: the last two are one past them. */
function inked({ width, points: bytes }: Picture): number[] {
  const box = [Infinity, Infinity, 0, 0];
  for (let at = 0; at < bytes.length; at += 3) {
    if (bytes[at] === 255 && bytes[at + 1] === 255 && bytes[at + 2] === 255) continue;
    const [x, y] = [(at / 3) % width, Math.floor(at / 3 / width)];
    box[0] = Math.min(box[0] ?? 0, x);
    box[1] = Math.min(box[1] ?? 0, y);
    box[2] = Math.max(box[2] ?? 0, x + 1);
    box[3] = Math.max(box[3] ?? 0, y + 1);
  }
  return box;
}

/** The rectangle is black to its edges, and there is nothing beside it. */
function isRectangle(picture: Picture, [left = 0, top = 0, right = 0, bottom = 0]: number[]): void {
  assert.deepEqual(inked(picture), [left, top, right, bottom]);
  const black = points(picture).filter((point) => point === '000000').length;
  assert.equal(black, (right - left) * (bottom - top));
}

// 72 by 144 points of the page are 200 by 400 of the picture. This is the rectangle of 50 by
// 100 whose upper left corner is 50 from the left and 50 from the top: a point of the picture
// that it touches is black, so it ends a little within its own edges.
const rectangle: PdfPage = { content: '0 0 0 rg 18.1 90.1 17.8 35.8 re f' };

test('page child: a page is drawn at 200 dots per inch, turned and straightened as told, a PDF with an open action draws and no other file changes, and the answer holds no byte of the original [FR-P4-082]', () =>
  withPageChild(async ({ ask, folder, root, input }) => {
    const bytes = pdf({ pages: [rectangle] });
    const upright = await drawn(ask, 'pdf', bytes);
    assert.deepEqual(sizeOf(upright), [200, 400]);
    isRectangle(upright, [50, 50, 100, 150]);
    // The turn is clockwise: what was at the top stands at the right.
    const right = await drawn(ask, 'pdf', bytes, { turn: 90 });
    assert.deepEqual(sizeOf(right), [400, 200]);
    isRectangle(right, [250, 50, 350, 100]);
    const over = await drawn(ask, 'pdf', bytes, { turn: 180 });
    assert.deepEqual(sizeOf(over), [200, 400]);
    isRectangle(over, [100, 250, 150, 350]);
    const left = await drawn(ask, 'pdf', bytes, { turn: 270 });
    assert.deepEqual(sizeOf(left), [400, 200]);
    isRectangle(left, [50, 100, 150, 150]);

    // The tilt is counter-clockwise, about the middle of the page (100, 200). By hand for 2.5
    // degrees: the corners go to (43.5, 52.3), (93.5, 50.1), (47.9, 152.2) and (97.8, 150.0).
    const tilted = await drawn(ask, 'pdf', bytes, { tilt: 2.5 });
    assert.deepEqual(sizeOf(tilted), [200, 400]);
    const near = (box: number[], expected: number[]): void => {
      box.forEach((value, at) => {
        assert.ok(Math.abs(value - (expected[at] ?? 0)) <= 2, box.join());
      });
    };
    near(inked(tilted), [43.5, 50.1, 97.8, 152.2]);
    // The other way the corners go to (56.6, 47.9), (106.5, 50.1), (52.2, 147.8) and (102.2, 150.0).
    near(inked(await drawn(ask, 'pdf', bytes, { tilt: -2.5 })), [52.2, 47.9, 106.5, 150]);
    // The turn first: the rectangle of the page turned by 90 is tilted about (200, 100).
    near(
      inked(await drawn(ask, 'pdf', bytes, { turn: 90, tilt: 2.5 })),
      [247.8, 43.5, 349.9, 97.8],
    );
    // What comes in from outside the page is white.
    const corner = await drawn(ask, 'pdf', bytes, { tilt: 45 });
    assert.equal(points(corner)[0], 'ffffff');
    assert.deepEqual(
      sizeOf(await drawn(ask, 'pdf', pdf({ pages: [{ box: '0 0 1 1' }] }), { tilt: 0.1 })),
      [3, 3],
    );

    // Red comes first and blue last, with a tilt and without one.
    const orange = pdf({ pages: [{ content: '1 .4 0 rg 0 0 72 144 re f' }] });
    for (const tilt of [0, 2.5]) {
      assert.equal(points(await drawn(ask, 'pdf', orange, { tilt }))[200 * 200 + 100], 'ff6600');
    }

    // A file that would act when it is opened or shown.
    const words = 'app.alert(this.path)';
    const script = `<</S/JavaScript/JS(${words})>>`;
    const link =
      '<</Type/Annot/Subtype/Link/Rect[0 0 72 144]/A<</S/URI/URI(http://127.0.0.1/a)>>>>';
    const acts = pdf({
      pages: [{ ...rectangle, more: `/Annots[${link}]/AA<</O${script}>>` }],
      catalogue: `/OpenAction${script}/AA<</WC${script}>>/Names<</JavaScript<</Names[(a)${script}]>>>>`,
    });
    // Whatever stands beside the runs and the received file, with the time of its last change.
    writeFileSync(join(folder, 'beside'), 'x');
    const beside = (): string[] =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .map((found) => join(found.parentPath, found.name))
        .filter((path) => path !== root && path !== input)
        .map((path) => `${path} ${String(statSync(path).mtimeMs)}`);
    const before = beside();
    assert.equal(before.length, 1);
    const outcome = await ask(acts, draws('pdf'));
    assert.ok(outcome.ok && outcome.answer.pictures[0]);
    isRectangle(outcome.answer.pictures[0], [50, 50, 100, 150]);
    assert.deepEqual(beside(), before);
    assert.deepEqual(readFileSync(input), acts);
    assert.deepEqual(outcome.answer.answer, {
      version: 1,
      outcome: 'drawn',
      pages: [{ number: 1, width: 200, height: 400, channels: 3, bytes: 240_000 }],
      drawingVersion: 'pd1-pdfium8216-pil13.0.0',
    });
    for (const word of ['JavaScript', words, 'URI', '%PDF']) {
      assert.ok(!outcome.answer.text.includes(word), word);
      assert.ok(!Buffer.from(outcome.answer.pictures[0].points).includes(word), word);
    }
  }));

test('page child: what a page shows beside its content is drawn: a stamp, a filled field and text in a font of the standard [FR-P4-082]', () =>
  withPageChild(async ({ ask }) => {
    const look = stream(
      Buffer.from('0 0 0 rg 0 0 18 36 re f'),
      '/Type/XObject/Subtype/Form/BBox[0 0 18 36]',
    );
    const mark = (words: string): string =>
      `<</Type/Annot/F 4/Rect[18 90 36 126]/AP<</N 5 0 R>>${words}>>`;
    const annotated = (words: string, catalogue = ''): Buffer =>
      pdf({
        pages: [{ more: '/Annots[6 0 R]' }],
        catalogue,
        objects: [look, mark(words)],
      });
    isRectangle(await drawn(ask, 'pdf', annotated('/Subtype/Stamp')), [50, 50, 100, 150]);
    const field = annotated('/Subtype/Widget/FT/Tx/T(a)/V(b)', '/AcroForm<</Fields[6 0 R]>>');
    isRectangle(await drawn(ask, 'pdf', field), [50, 50, 100, 150]);

    const text = await drawn(
      ask,
      'pdf',
      pdf({
        pages: [
          {
            content: 'BT /F 24 Tf 9 90 Td (HI) Tj ET',
            more: '/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>',
          },
        ],
      }),
    );
    // Capitals of 24 points at 90 from the bottom: the last row above the line is 150.
    const [left = 0, top = 0, end = 0, bottom = 0] = inked(text);
    assert.ok(left >= 25 && end <= 125 && top >= 80 && Math.abs(bottom - 150) <= 1);
  }));

test('page child: an image is drawn point by point at its own size, and its turn is clockwise [FR-P4-082] [ADR-010]', () =>
  withPageChild(async ({ ask }) => {
    const [white, black] = ['ffffff', '000000'];
    // One bit: a row of nine points and one of black.
    const oneBit = tiff([
      { width: 1, height: 1, data: Buffer.of(0) },
      { width: 9, height: 2, data: Buffer.of(0b10100000, 0x80, 0, 0) },
    ]);
    const second = await drawn(ask, 'tiff', oneBit, { number: 2 });
    assert.deepEqual(sizeOf(second), [9, 2]);
    assert.deepEqual(points(second), [
      ...[white, black, white, black, black, black, black, black, white],
      ...Array<string>(9).fill(black),
    ]);
    assert.equal(reduced(second).bits, 1);
    assert.deepEqual(points(await drawn(ask, 'tiff', oneBit)), [black]);
    // As most scans are written.
    const fax = await drawn(ask, 'tiff', tiff([faxed]));
    assert.deepEqual(points(fax), [
      ...Array<string>(8).fill(white),
      ...Array<string>(16).fill(black),
    ]);

    // Two by three greys, each another one: 0 1 / 2 3 / 4 5.
    const grey = png({
      ...{ width: 2, height: 3, colourType: 0 },
      rows: [
        [0, 1],
        [2, 3],
        [4, 5],
      ],
    });
    const shown = async (turn: 0 | 90 | 180 | 270): Promise<[number[], number[]]> => {
      const picture = await drawn(ask, 'png', grey, { turn });
      return [sizeOf(picture), points(picture).map((point) => parseInt(point.slice(4), 16))];
    };
    assert.deepEqual(await shown(0), [
      [2, 3],
      [0, 1, 2, 3, 4, 5],
    ]);
    assert.deepEqual(await shown(90), [
      [3, 2],
      [4, 2, 0, 5, 3, 1],
    ]);
    assert.deepEqual(await shown(180), [
      [2, 3],
      [5, 4, 3, 2, 1, 0],
    ]);
    assert.deepEqual(await shown(270), [
      [3, 2],
      [1, 3, 5, 0, 2, 4],
    ]);

    // Where a scanner says how its rows lie, the survey and the drawing agree on the size.
    const lying = tiff([{ width: 9, height: 2, orientation: 6, data: Buffer.of(0, 0, 0, 0) }]);
    assert.equal(
      verdict(await ask(lying, { version: 1, mode: 'survey', kind: 'tiff' })),
      'surveyed 2x9',
    );
    assert.deepEqual(sizeOf(await drawn(ask, 'tiff', lying)), [2, 9]);

    // The brightness, the blue and the red of pure red, green and blue, by the standard.
    const [red, green, blue] = [
      [76, 85, 255],
      [150, 44, 21],
      [29, 255, 107],
    ];
    const blocks = [
      [red, green],
      [blue, [255, 128, 128]],
    ];
    const at = (picture: Picture, x: number, y: number): number[] => [
      ...picture.points.subarray((y * picture.width + x) * 3, (y * picture.width + x) * 3 + 3),
    ];
    for (const bytes of [
      jpeg({ blocks: blocks }),
      jpeg({ blocks: blocks, isProgressive: true }),
      // What a camera says of how it was held is not applied: a page has a turn of its own.
      jpeg({ blocks: blocks, segments: [heldAs(6)] }),
    ]) {
      const picture = await drawn(ask, 'jpeg', bytes);
      assert.deepEqual(sizeOf(picture), [16, 16]);
      for (const [x, y, colour] of [
        [0, 0, [255, 0, 0]],
        [15, 0, [0, 255, 0]],
        [0, 15, [0, 0, 255]],
        [15, 15, [255, 255, 255]],
      ] as const) {
        const found = at(picture, x, y);
        assert.ok(
          found.every((value, part) => Math.abs(value - (colour[part] ?? 0)) <= 3),
          `${String([x, y])}: ${String(found)}`,
        );
      }
      assert.equal(reduced(picture).channels, 3);
    }
  }));

test('page child: an image with a cover, a palette, more bits or inks is drawn as it looks on paper [FR-P4-082]', () =>
  withPageChild(async ({ ask }) => {
    const all = async (kind: PageKind, bytes: Buffer): Promise<string[]> =>
      points(await drawn(ask, kind, bytes));
    // Black that covers nothing, half and all: the paper under it is white.
    const covered = png({
      ...{ width: 3, height: 1, colourType: 6 },
      rows: [[0, 0, 0, 0, 0, 0, 0, 128, 0, 0, 0, 255]],
    });
    assert.deepEqual(await all('png', covered), ['ffffff', '7f7f7f', '000000']);
    const palette = png({
      ...{ width: 3, height: 1, colourType: 3, rows: [[2, 1, 0]] },
      chunks: [
        ['PLTE', [1, 2, 3, 250, 0, 0, 9, 9, 9]],
        ['tRNS', [255, 255, 0]],
      ],
    });
    assert.deepEqual(await all('png', palette), ['ffffff', 'fa0000', '010203']);
    // Sixteen bits a grey: each is as bright as in eight, and none is white but white.
    const deep = [0x00, 0x00, 0x01, 0x01, 0x80, 0x80, 0xff, 0xff];
    const greys = ['000000', '010101', '808080', 'ffffff'];
    assert.deepEqual(
      await all('png', png({ width: 4, height: 1, bits: 16, colourType: 0, rows: [deep] })),
      greys,
    );
    assert.deepEqual(
      await all('tiff', tiff([{ width: 4, height: 1, bits: 16, data: Buffer.from(deep) }])),
      greys,
    );
    // Inks, inverted as every program writes them: none, and black alone.
    const inks = jpeg({
      blocks: [
        [
          [255, 255, 255, 255],
          [255, 255, 255, 0],
        ],
      ],
      segments: [[0xee, Buffer.from('Adobe\0\x64\0\0\0\0\0', 'latin1')]],
    });
    const picture = await all('jpeg', inks);
    assert.deepEqual([picture[0], picture[15]], ['ffffff', '000000']);
  }));

test('page child: two runs over one page give the same points and the same raw picture hash, and a changed turn gives another [ADR-009]', () =>
  withPageChild(async ({ ask }) => {
    const bytes = pdf({ pages: [rectangle] });
    for (const own of [{}, { tilt: 2.5 }]) {
      const one = reduced(await drawn(ask, 'pdf', bytes, own));
      const other = reduced(await drawn(ask, 'pdf', bytes, own));
      assert.deepEqual(one, other);
      assert.deepEqual(rawPictureHash(one), rawPictureHash(other));
      assert.deepEqual(encoded(one), encoded(other));
      const turned = reduced(await drawn(ask, 'pdf', bytes, { ...own, turn: 180 }));
      assert.notDeepEqual(rawPictureHash(turned), rawPictureHash(one));
    }
  }));

test('page child: a request draws the pages it names, up to ten and to 200 megapixels, and none of them past that [FR-P4-003]', () =>
  withPageChild(async ({ ask }) => {
    const numbers = (count: number): Partial<PageToDraw>[] =>
      Array.from({ length: count }, (_, at) => ({ number: at + 1 }));
    // The page of each number holds a bar as many points wide.
    const bars = Array.from({ length: 12 }, (_, at) => ({
      box: '0 0 72 72',
      content: `0 0 0 rg 0 0 ${String((at + 1) * 3.6)} 72 re f`,
    }));
    const outcome = await ask(pdf({ pages: bars }), draws('pdf', ...numbers(9), { number: 12 }));
    assert.ok(outcome.ok);
    const { answer, pictures } = outcome.answer;
    assert.deepEqual(
      answer.outcome === 'drawn' && answer.pages.map(({ number }) => number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 12],
    );
    assert.deepEqual(
      pictures.map((picture) => inked(picture)[2]),
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 120],
    );

    // Two of 100 megapixels, and one more megapixel: 360 points are 1,000 of a picture.
    const large = { box: '0 0 3600 3600' };
    const pages = [large, large, { box: '0 0 360 360' }];
    assert.equal(
      verdict(await ask(pdf({ pages }), draws('pdf', ...numbers(3)))),
      'over_draw_limit drawMegapixels',
    );
    assert.equal(verdict(await ask(pdf({ pages }), draws('pdf', { number: 3 }))), 'drawn 1');
  }));
