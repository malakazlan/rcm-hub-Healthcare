import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  layerFile,
  names,
  type LayerWord,
  type PageKind,
  type PageToDraw,
} from '@rcm/page-child-contract';
import type { Picture } from '@rcm/picture';
import {
  jpeg,
  pdf,
  png,
  readPages,
  stream,
  textPage,
  tiff,
  verdict,
  withPageChild,
  type Place,
  type TextLine,
} from './index.ts';

const page: PageToDraw = { number: 1, turn: 0, tilt: 0 };
const asks = (mode: 'draw' | 'layer', kind: PageKind = 'pdf', ...pages: Partial<PageToDraw>[]) => ({
  ...{ version: 1 as const, mode, kind },
  pages: (pages.length === 0 ? [{}] : pages).map((own) => ({ ...page, ...own })),
});

/** The words that the file has for its first page. */
async function layerOf(
  ask: Place['ask'],
  bytes: Buffer,
  own: Partial<PageToDraw> = {},
): Promise<LayerWord[]> {
  const outcome = await ask(bytes, asks('layer', 'pdf', own));
  const [words] = outcome.ok ? outcome.answer.layers : [];
  assert.ok(words, verdict(outcome));
  return words;
}
const texts = (words: LayerWord[]): string[] => words.map(({ text }) => text);

type Box = LayerWord['box'];

/** Left, top, right and bottom of the dark points in and around a box, the last two one past. */
function inkAround({ width, height, points }: Picture, box: Box, around: number): number[] {
  const ink = [Infinity, Infinity, 0, 0];
  const [right, bottom] = [box.left + box.width + around, box.top + box.height + around];
  for (let y = Math.max(0, box.top - around); y < Math.min(height, bottom); y += 1) {
    for (let x = Math.max(0, box.left - around); x < Math.min(width, right); x += 1) {
      if ((points[(y * width + x) * 3] ?? 255) >= 128) continue;
      ink[0] = Math.min(ink[0] ?? 0, x);
      ink[1] = Math.min(ink[1] ?? 0, y);
      ink[2] = Math.max(ink[2] ?? 0, x + 1);
      ink[3] = Math.max(ink[3] ?? 0, y + 1);
    }
  }
  return ink;
}

/** Each box holds every dark point of its word, and is at most so many points wider. */
function areOnInk(picture: Picture, words: LayerWord[], over = 3): void {
  for (const { text, box } of words) {
    const [left = 0, top = 0, right = 0, bottom = 0] = inkAround(picture, box, 12);
    const beyond = [
      left - box.left,
      top - box.top,
      box.left + box.width - right,
      box.top + box.height - bottom,
    ];
    assert.ok(
      beyond.every((points) => points >= 0 && points <= over),
      `${text}: ${beyond.join()}`,
    );
  }
}

/** Thirty invented words, five in a row, each at a place of its own. */
const known = [
  ...['BALANCE', 'DUE', 'paying', 'quarter', '1,234.50'],
  ...['Copy', 'of', 'the', 'letter', 'sent'],
  ...['Office', 'visit', 'gauze', 'jumbo', '$17.05'],
  ...['remark', 'sum', 'can', 'N56', '01/02/2030'],
  ...['Totals:', 'plan', 'Quill', 'fjord', '(12)'],
  ...['yes', 'WAX', 'zigzag', 'bpdq', 'end.'],
].map((text, at): TextLine => ({
  text,
  x: 40 + (at % 5) * 110,
  y: 720 - Math.floor(at / 5) * 120,
}));
const inTurn = known.map(({ text }) => text);

test('layer child: the words of a text layer stand on the ink that is drawn for them, however the page lies [FR-P4-071]', () =>
  withPageChild(async ({ ask }) => {
    const both = async (
      bytes: Buffer,
      own: Partial<PageToDraw> = {},
    ): Promise<[Picture, LayerWord[]]> => {
      const outcome = await ask(bytes, asks('draw', 'pdf', own));
      const [picture] = outcome.ok ? outcome.answer.pictures : [];
      assert.ok(picture, verdict(outcome));
      return [picture, await layerOf(ask, bytes, own)];
    };

    const upright = pdf({ pages: [textPage(known)] });
    const [picture, words] = await both(upright);
    assert.deepEqual([picture.width, picture.height], [1_700, 2_200]);
    assert.deepEqual(texts(words), inTurn);
    assert.ok(words.every(({ fontSize }) => fontSize === 12));
    areOnInk(picture, words);
    // Of the first word by hand: 40 of 72 of an inch are 111 points of the picture and its line
    // stands 72 of 72 from the top, which is 200. Its letters are 8.6 high, which is 24.
    const [first] = words;
    assert.ok(first);
    assert.ok(Math.abs(first.box.left - 111) <= 4, String(first.box.left));
    assert.ok(Math.abs(first.box.top + first.box.height - 200) <= 2, String(first.box.top));
    assert.ok(Math.abs(first.box.height - 24) <= 2, String(first.box.height));

    for (const turn of [90, 180, 270] as const) {
      const [turned, moved] = await both(upright, { turn });
      assert.deepEqual(texts(moved), inTurn);
      areOnInk(turned, moved);
    }

    // A page that the file itself shows turned, of which only a part is shown.
    for (const more of ['/Rotate 90', '/Rotate 270/CropBox[20 30 600 780]']) {
      const lying = pdf({ pages: [textPage(known, { more, box: '10 5 622 797' })] });
      for (const turn of [0, 90] as const) {
        const [shown, moved] = await both(lying, { turn });
        assert.deepEqual(texts(moved), inTurn);
        areOnInk(shown, moved);
      }
    }

    // Straightened by five degrees: a box stands around what became of its letters.
    for (const own of [{ tilt: 5 }, { tilt: -5 }, { tilt: 5, turn: 90 as const }]) {
      const [tilted, moved] = await both(upright, own);
      assert.deepEqual(texts(moved), inTurn);
      areOnInk(tilted, moved, 5);
    }
  }));

test('layer child: words keep the order of the file, break at a space and at a wide gap, and lose no sign [FR-P4-071]', () =>
  withPageChild(async ({ ask }) => {
    const words = async (lines: TextLine[]): Promise<string[]> =>
      texts(await layerOf(ask, pdf({ pages: [textPage(lines)] })));
    // The last line of the page comes first in the file.
    assert.deepEqual(
      await words([
        { text: 'lower  line', x: 72, y: 300 },
        { text: 'upper line', x: 72, y: 700 },
      ]),
      ['lower', 'line', 'upper', 'line'],
    );
    assert.deepEqual(
      await words([
        { text: '1,234.50 l.i.l (a\\b) - 7', x: 72, y: 700 },
        { text: 'exam-', x: 300, y: 600 },
        { text: 'ple', x: 72, y: 586 },
      ]),
      ['1,234.50', 'l.i.l', '(a\\b)', '-', '7', 'exam-', 'ple'],
    );
    const spaced = (content: string): Promise<LayerWord[]> =>
      layerOf(ask, pdf({ pages: [{ ...textPage([]), content: `BT /F 12 Tf ${content} ET` }] }));
    // Letters set a little apart, and so far apart that they are two words: 6 and 12 points.
    assert.deepEqual(texts(await spaced('72 700 Td [(AB) -100 (CD) -1000 (EF)] TJ')), [
      'ABCD',
      'EF',
    ]);
    // The library makes one word of signs that are set evenly apart. By hand: a sign of this word
    // is 6.7 points wide or 8, so that 3 points between them are little and 5 are wide.
    assert.deepEqual(texts(await spaced('3 Tc 72 700 Td (PAPA) Tj')), ['PAPA']);
    assert.deepEqual(texts(await spaced('5 Tc 72 700 Td (PAPA) Tj')), ['P', 'A', 'P', 'A']);
    // The size as it is drawn, whatever the file calls it.
    assert.deepEqual(
      (await spaced('.75 0 0 .75 72 700 Tm (small) Tj')).map(({ fontSize }) => fontSize),
      [9],
    );
    // A word of more signs than one may have is two.
    const long = 'ab'.repeat(120);
    const [one, other, ...more] = await words([{ text: long, x: 20, y: 700, size: 2 }]);
    assert.deepEqual([one, other, more], [long.slice(0, 200), long.slice(200), []]);
    assert.deepEqual(await words([]), []);
  }));

/** Shapes without ink, as a program that reads scans lays them over the picture. */
const unseen = [
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[.001 0 0 .001 0 0]
/CharProcs<</a 6 0 R>>/Encoding<</Type/Encoding/Differences[65/a/a/a/a]>>
/FirstChar 65/LastChar 68/Widths[600 600 600 600]/ToUnicode 7 0 R>>`,
  stream(Buffer.from('600 0 d0')),
  // A is P, B is A, C is a sign past the first plane and D is a control sign.
  stream(
    Buffer.from(
      `begincmap 1 begincodespacerange <00> <FF> endcodespacerange 4 beginbfchar
<41> <0050> <42> <0041> <43> <D83DDE00> <44> <0001> endbfchar endcmap`,
    ),
  ),
];

test('layer child: text that nobody sees is told of too: pale, tiny, beside the page and without a shape [FR-P4-072]', () =>
  withPageChild(async ({ ask }) => {
    const hidden = await layerOf(
      ask,
      pdf({
        pages: [
          textPage([
            { text: 'PALER', x: 72, y: 700, colour: '1 g' },
            { text: 'tiny', x: 72, y: 600, size: 4 },
            { text: 'beside', x: 700, y: 500 },
            { text: 'PAID', x: 72, y: 400, colour: '1 g' },
            { text: 'DUES', x: 72, y: 400 },
          ]),
        ],
      }),
    );
    assert.deepEqual(
      hidden.map(({ text, fontSize }) => [text, fontSize]),
      [
        ['PALER', 12],
        ['tiny', 4],
        ['beside', 12],
        ['PAID', 12],
        ['DUES', 12],
      ],
    );
    // One beside the page is told of at the edge that it is nearest to.
    const [, , beside] = hidden;
    assert.ok(beside);
    assert.deepEqual([beside.box.left, beside.box.width], [1_699, 1]);

    const over = pdf({
      pages: [
        {
          ...{ box: '0 0 612 792', more: '/Resources<</Font<</F 5 0 R>>>>' },
          content: 'BT /F 10 Tf 72 700 Td (ABCD AB) Tj 0 -100 Td (D) Tj ET',
        },
      ],
      objects: unseen,
    });
    const [first, second, ...none] = await layerOf(ask, over);
    assert.ok(first && second);
    // Without a shape a sign is as large as its font: 10 of 72 are 28 points, 6 are 17.
    assert.deepEqual([first.text, second.text, none], ['PA\u{1f600}', 'PA', []]);
    assert.ok(Math.abs(second.box.height - 28) <= 2, String(second.box.height));
    assert.ok(Math.abs(second.box.width - 33) <= 2, String(second.box.width));
  }));

test('layer child: a page with too many words, or too long a file, has none, and the other pages have theirs [SR-P4-007]', () =>
  withPageChild(async ({ ask }) => {
    const box = '0 0 3600 3600';
    const lines = (count: number, text: string): TextLine[] =>
      Array.from({ length: count }, (_, at) => ({ text, x: 10, y: 3_590 - at * 3, size: 2 }));
    const pages = [
      textPage([{ text: 'one two', x: 72, y: 700 }]),
      textPage(lines(200, 'a '.repeat(100)), { box }),
      textPage([...lines(200, 'a '.repeat(100)), { text: 'b', x: 10, y: 100 }], { box }),
    ];
    const all = pages.map((_, at) => ({ number: at + 1 }));
    assert.equal(
      verdict(await ask(pdf({ pages }), asks('layer', 'pdf', ...all))),
      'layered 2 20000 over_limit',
    );
    // 1,800 words of 200 signs, of which each is written in the file with six.
    const long = [textPage(lines(180, `${'ã'.repeat(100)} `.repeat(10)), { box }), ...pages];
    const outcome = await ask(
      pdf({ pages: long }),
      asks('layer', 'pdf', all[0] ?? {}, { number: 2 }),
    );
    assert.equal(verdict(outcome), 'layered over_limit 2');
    // By hand: 2,000 words of 200 signs are 400,000, and 10,600 are 2,120,000, past the 2,097,152
    // that a file may have.
    const signs = [200, 1_060].map((count) =>
      textPage(lines(count, `${'a'.repeat(200)} `.repeat(10)), { box }),
    );
    const past = await ask(pdf({ pages: signs }), asks('layer', 'pdf', ...all.slice(0, 2)));
    assert.equal(verdict(past), 'layered 2000 over_limit');
    assert.equal(past.ok ? past.answer.layers.length : null, 1);
  }));

test('layer child: only a PDF has a text layer, and a page that is not there is refused [SR-P4-007]', () =>
  withPageChild(async ({ ask }) => {
    const grey = png({ width: 2, height: 1, colourType: 0, rows: [[1, 2]] });
    const images: [PageKind, Buffer][] = [
      ['png', grey],
      ['jpeg', jpeg({ blocks: [[[1, 128, 128]]] })],
      ['tiff', tiff([{ width: 8, height: 1, data: Buffer.of(0xff) }])],
    ];
    for (const [kind, bytes] of images) {
      assert.equal(verdict(await ask(bytes, asks('layer', kind))), 'kind_mismatch', kind);
    }
    assert.equal(verdict(await ask(grey, asks('layer'))), 'kind_mismatch');
    const whole = pdf({ pages: [textPage(known)] });
    const missing = await ask(whole, asks('layer', 'pdf', {}, { number: 2 }));
    assert.equal(verdict(missing), 'page_missing 2');
    assert.equal(verdict(await ask(whole.subarray(0, 300), asks('layer'))), 'broken');
  }));

test('layer child: an answer that names a layer without its file, or with another one, is no answer [SR-P4-007]', async () => {
  const output = mkdtempSync(join(tmpdir(), 'rcm-page-layer-'));
  try {
    const words = [{ text: 'a', box: { left: 0, top: 0, width: 1, height: 1 }, fontSize: null }];
    const file = JSON.stringify({ version: 1, words });
    const told = (count: number, bytes = file.length): void => {
      const pages = [{ number: 1, words: count, bytes }];
      const drawingVersion = 'pd1-pdfium1-pil1';
      const answer = { version: 1, outcome: 'layered', pages, drawingVersion };
      writeFileSync(join(output, names.answer), JSON.stringify(answer));
    };
    const path = join(output, layerFile(1));
    mkdirSync(join(output, names.pages));
    told(1);
    await assert.rejects(readPages(output), { code: 'ENOENT' });
    writeFileSync(path, file);
    assert.equal((await readPages(output)).layers.length, 1);
    told(2);
    await assert.rejects(readPages(output), { message: 'layer_file' });
    told(1, file.length + 1);
    await assert.rejects(readPages(output), { message: 'layer_file' });
    told(1);
    rmSync(path);
    writeFileSync(join(output, 'aaa'), file);
    symlinkSync('../aaa', path);
    await assert.rejects(readPages(output), { message: 'layer_file' });
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
