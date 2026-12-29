import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pageDrawChild, pdf, readPages, runLimits as drawLimits } from '@rcm/page-child-test';
import type { Request as PageRequest } from '@rcm/page-child-contract';
import type { Rectangle } from '@rcm/read-child-contract';
import {
  answered,
  blank,
  boundsOf,
  childWith,
  clean,
  ink,
  inkShareOf,
  overlap,
  turned,
  verdict,
  withReadChild,
  words,
  workerFolder,
  writeLine,
  type Page,
} from './index.ts';

const area = ({ width, height }: Rectangle): number => width * height;

test('read: a fixture page of 40 known words gives 40 words, each box covering its word and no other, each confidence in [0, 1] with three decimals [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    const { page, boxes } = clean();
    assert.equal(words.length, 40);
    const { answer, words: file, files } = answered(await ask(page));
    assert.ok(answer.outcome === 'read' && file);
    assert.deepEqual(files, ['answer.json', 'words.json']);
    assert.equal(answer.words, 40);
    assert.equal(file.words.length, 40);
    // At most two of the forty may be read as something else: the first setting.
    const wrong = file.words.flatMap(({ text }, at) =>
      text === words[at] ? [] : [`${words[at] ?? ''}: ${text}`],
    );
    assert.ok(wrong.length <= 2, wrong.join());
    file.words.forEach(({ box, confidence }, at) => {
      assert.deepEqual(
        boxes.flatMap((drawn, of) => (overlap(box, drawn) > 0 ? [of] : [])),
        [at],
      );
      const drawn = boxes[at] ?? box;
      assert.ok(overlap(box, drawn) >= 0.8 * area(drawn), String(at));
      assert.ok(confidence >= 0 && confidence <= 1);
      assert.match(String(confidence), /^[01](?:\.\d{1,3})?$/);
    });
    // The page has eight lines.
    const lines = file.words.map(({ line }) => Object.values(line).join());
    assert.equal(new Set(lines).size, 8);
    assert.deepEqual(file.notRead, []);

    const letters = file.words.reduce((sum, { text }) => sum + text.length, 0);
    const mean = file.words.reduce((sum, w) => sum + w.confidence * w.text.length, 0) / letters;
    assert.ok(Math.abs((answer.meanConfidence ?? -1) - mean) <= 0.000501);
    assert.ok(mean > 0.8, String(mean));
    assert.ok(Math.abs(answer.inkShare - inkShareOf(page)) <= 0.000001);
  }));

test("read: on the fixture pages every box intersects exactly one drawn word's rectangle, measured [NF-P4-18]", () =>
  withReadChild(async ({ ask }) => {
    const { page, boxes } = clean();
    // The same lines closer together, at the right edge and at the foot of the page.
    const close = blank();
    const lines = ['PAID 4821 FOR CLAIM', 'BALANCE DUE 1947', 'WRITE OFF 5302'];
    const closeBoxes = lines.flatMap((line, at) => writeLine(close, line, 1_100, 2_050 + at * 45));
    let measured = 0;
    for (const [picture, drawn, dpi] of [
      [page, boxes, 200],
      [page, boxes, 96],
      [close, closeBoxes, 200],
    ] as const) {
      const { words: file } = answered(await ask(picture, 'read', {}, dpi));
      assert.equal(file?.words.length, drawn.length);
      for (const { box } of file.words) {
        assert.equal(drawn.filter((one) => overlap(one, box) > 0).length, 1);
        measured += 1;
      }
    }
    assert.equal(measured, 40 + 40 + 10);
  }));

test('read: a picture turned clockwise by 90 is answered 270, by 180 is 180 and by 270 is 90: the turn, clockwise, that makes it upright [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    const { page } = clean();
    const right = turned(page);
    assert.deepEqual([right.width, right.height], [2_200, 1_700]);
    // By hand: the letter at the upper left of the page stands at the upper right.
    const [first] = clean().boxes;
    assert.deepEqual([first?.left, first?.top], [200, 200]);
    const at = (200 * right.width + (2_200 - 1 - 200)) * 3;
    assert.deepEqual([right.points[at], right.points[at + 3]], [0, 0xff]);

    const over = turned(right);
    const said: string[] = [];
    for (const picture of [page, right, over, turned(over)]) {
      const outcome = await ask(picture, 'orient');
      const { answer, files } = answered(outcome);
      assert.ok(answer.outcome === 'oriented' && answer.confidence > 0);
      assert.deepEqual(files, ['answer.json']);
      said.push(verdict(outcome));
    }
    assert.deepEqual(said, ['oriented 0', 'oriented 270', 'oriented 180', 'oriented 90']);
  }));

test('read: a blank page has no words, no confidence and no ink, and no side of it is up [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    for (const page of [blank(), blank(1, 1)]) {
      const { answer, files } = answered(await ask(page));
      assert.ok(answer.outcome === 'read');
      const { words: count, meanConfidence, inkShare } = answer;
      assert.deepEqual([count, meanConfidence, inkShare], [0, null, 0]);
      assert.deepEqual(files, ['answer.json']);
      assert.equal(verdict(await ask(page, 'orient')), 'unoriented');
    }
    // One black point is a word of nothing, and it is all ink.
    const dot: Page = { ...blank(1, 1), points: Buffer.alloc(3) };
    const { answer } = answered(await ask(dot));
    assert.ok(answer.outcome === 'read' && answer.inkShare === 1);
  }));

test('read: a point is ink when the third of its three bytes is under 128, and there are as many as were drawn [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    const shares: number[] = [];
    // By hand: (127 + 128 + 128) / 3 is 127.67 and counts as 127; 384 / 3 is 128.
    for (const [red, green, blue] of [
      [127, 128, 128],
      [128, 128, 128],
      [255, 128, 0],
      [255, 129, 0],
      [0, 255, 255],
      [255, 0, 0],
    ] as const) {
      const page = blank(200, 100);
      // A quarter of the page.
      for (let at = 0; at < 5_000; at += 1) page.points.set([red, green, blue], at * 3);
      const { answer } = answered(await ask(page));
      assert.ok(answer.outcome === 'read');
      shares.push(answer.inkShare);
    }
    assert.deepEqual(shares, [0.25, 0, 0.25, 0, 0, 0.25]);
    // One point of two million, each side of where the parts that are counted at once meet.
    const long = blank(2_000, 1_000);
    ink(long, { left: 575, top: 524, width: 2, height: 1 });
    const { answer } = answered(await ask(long));
    assert.ok(answer.outcome === 'read' && answer.inkShare === 0.000001);
  }));

test('read: ink that no word stands for is named as not read, and a rule and a frame around words are not [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    const { page, boxes } = clean();
    // A rule across the page and one down its side, and a frame around the words.
    ink(page, { left: 100, top: 1_000, width: 1_500, height: 3 });
    ink(page, { left: 1_650, top: 100, width: 3, height: 2_000 });
    const around = { left: 150, top: 150, width: 1_000, height: 760 };
    for (const side of [
      { ...around, height: 3 },
      { ...around, width: 3 },
      { ...around, left: 1_147, width: 3 },
      { ...around, top: 907, height: 3 },
    ]) {
      ink(page, side);
    }
    assert.ok(boxes.every((box) => overlap(box, around) === area(box)));
    // Solid blocks, 12 points high, each of which touches the next one.
    const row = (left: number, top: number): Rectangle =>
      boundsOf(
        Array.from({ length: 6 }, (_, at) =>
          ink(page, { left: left + at * 20, top: top + (at % 2) * 6, width: 20, height: 12 }),
        ),
      );
    const blocks = row(900, 1_500);
    const { words: file } = answered(await ask(page));
    assert.equal(file?.words.length, 40);
    assert.deepEqual(file.notRead, [blocks]);
    assert.ok(file.words.every(({ box }) => overlap(box, blocks) === 0));
  }));

test('read: a page of ink without a word keeps the areas of the ink [FR-P4-012]', () =>
  withReadChild(async ({ ask }) => {
    const page = blank();
    const blocks = [
      { left: 200, top: 300, width: 300, height: 120 },
      { left: 900, top: 1_200, width: 400, height: 200 },
    ];
    for (const block of blocks) ink(page, block);
    const asked = answered(await ask(page));
    assert.ok(asked.answer.outcome === 'read');
    assert.deepEqual([asked.answer.words, asked.answer.meanConfidence], [0, null]);
    assert.deepEqual(asked.files, ['answer.json', 'words.json']);
    assert.deepEqual(asked.words, { version: 1, words: [], notRead: blocks });
  }));

test('read: which ink is not read: how high and how wide it is, what is put together, and at most 500 areas [FR-P4-012]', () =>
  withReadChild(async ({ folder }) => {
    // The engine saw one word, 100 points wide and 20 high.
    const word = [5, 1, 1, 1, 1, 1, 500, 100, 100, 20, '90', 'A'].join('\t');
    const child = childWith(folder, `def words_of(picture):\n    return ${JSON.stringify(word)}\n`);
    await withReadChild(
      async ({ ask }) => {
        const found = async (boxes: Rectangle[], dpi = 200): Promise<Rectangle[]> => {
          const page = blank();
          for (const box of boxes) ink(page, box);
          return answered(await ask(page, 'read', {}, dpi)).words?.notRead ?? [];
        };
        const box = (left: number, top: number, width: number, height: number): Rectangle => ({
          ...{ left, top },
          ...{ width, height },
        });
        assert.deepEqual(await found([box(0, 0, 17, 9), box(100, 0, 16, 9), box(200, 0, 17, 8)]), [
          box(0, 0, 17, 9),
        ]);
        // At 400 dots an inch the same lengths are half as long.
        assert.deepEqual(await found([box(0, 0, 33, 17), box(100, 0, 17, 9)], 400), [
          box(0, 0, 33, 17),
        ]);
        // One point of the word's box, and beside it.
        assert.deepEqual(await found([box(599, 119, 40, 40)]), []);
        assert.deepEqual(await found([box(600, 100, 40, 20)]), [box(600, 100, 40, 20)]);

        // By a corner two are two pieces of ink and one area, and a point apart they are two.
        assert.deepEqual(await found([box(0, 300, 20, 20), box(20, 320, 20, 20)]), [
          box(0, 300, 40, 40),
        ]);
        assert.deepEqual(await found([box(0, 300, 20, 20), box(21, 300, 20, 20)]), [
          box(0, 300, 20, 20),
          box(21, 300, 20, 20),
        ]);
        // The area of the last two reaches back over the first.
        assert.deepEqual(
          await found([box(300, 310, 20, 20), box(100, 300, 20, 100), box(120, 400, 300, 20)]),
          [box(100, 300, 320, 120)],
        );

        const many = (count: number): Rectangle[] =>
          Array.from({ length: count }, (_, at) =>
            box((at % 50) * 30, 200 + Math.floor(at / 50) * 20, 20, 10),
          );
        assert.deepEqual(await found(many(500)), many(500));
        assert.deepEqual(await found(many(502)), [...many(499), boundsOf(many(502).slice(499))]);
      },
      { child },
    );
  }));

test('read: two runs over one picture give byte-equal words files [ADR-009]', () =>
  withReadChild(async ({ ask }) => {
    const { page } = clean();
    const [one, other] = [answered(await ask(page)), answered(await ask(page))];
    assert.ok(one.wordsText !== undefined && one.wordsText.length > 4_000);
    assert.equal(other.wordsText, one.wordsText);
    assert.equal(other.text, one.text);
    const turns = [await ask(page, 'orient'), await ask(page, 'orient')].map(
      (outcome) => answered(outcome).text,
    );
    assert.equal(turns[1], turns[0]);
  }));

test("read: the structure test pins the wheel's version and both models' hashes, and the child's readerVersion names them [ADR-009]", () =>
  withReadChild(async ({ ask }) => {
    const pins = JSON.parse(readFileSync(join(workerFolder, 'pins.json'), 'utf8')) as {
      tesseract: { version: string };
      models: Record<'eng' | 'osd', { file: string; sha256: string }>;
    };
    const digest = (name: 'eng' | 'osd'): string => {
      const { file, sha256 } = pins.models[name];
      const found = createHash('sha256')
        .update(readFileSync(join(workerFolder, file)))
        .digest('hex');
      assert.equal(found, sha256);
      return found.slice(0, 8);
    };
    const expected = `rd1-tess${pins.tesseract.version}-eng${digest('eng')}-osd${digest('osd')}`;
    for (const mode of ['read', 'orient'] as const) {
      const { answer } = answered(await ask(blank(), mode));
      assert.equal('readerVersion' in answer && answer.readerVersion, expected);
    }
  }));

test('read: a page that the drawing child made of a PDF gives the words of the PDF [FR-P4-012] [FR-P4-071]', () =>
  withReadChild(async ({ ask, sandbox, input }) => {
    const lines = ['Remittance advice for claim 70356', 'Amount paid 846.20 on 14 March'];
    const text = lines.map((line) => `(${line}) Tj 0 -30 Td`).join(' ');
    writeFileSync(
      input,
      pdf({
        pages: [
          {
            box: '0 0 612 792',
            content: `BT /F 14 Tf 72 700 Td ${text} ET`,
            more: '/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>',
          },
        ],
      }),
    );
    const request: PageRequest = {
      ...{ version: 1, mode: 'draw', kind: 'pdf' },
      pages: [{ number: 1, turn: 0, tilt: 0 }],
    };
    const drawn = await sandbox.run(
      pageDrawChild(),
      { input: { path: input, request }, limits: drawLimits },
      readPages,
    );
    const [picture] = drawn.ok ? drawn.answer.pictures : [];
    assert.ok(picture);
    const { width, height, points } = picture;
    assert.deepEqual([width, height], [1_700, 2_200]);
    const { words: file } = answered(await ask({ width, height, points: Buffer.from(points) }));
    const read = file?.words.map((word) => word.text) ?? [];
    for (const word of lines.join(' ').split(' ')) assert.ok(read.includes(word), word);
  }));
