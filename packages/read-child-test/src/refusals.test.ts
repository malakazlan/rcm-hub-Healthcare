import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { names } from '@rcm/read-child-contract';
import type { Child } from '@rcm/sandbox';
import {
  answered,
  blank,
  childWith,
  clean,
  readChild,
  readRun,
  requestFor,
  runLimits,
  verdict,
  withReadChild,
  type Page,
} from './index.ts';

/** The table of the engine for words side by side, each with a box of its own. */
const tableOf = (words: { text: string; conf?: string }[]): string =>
  words
    .map(({ text, conf = '90' }, at) =>
      [5, 1, 1, 1, 1, at + 1, at % 1_000, Math.floor(at / 1_000), 1, 1, conf, text].join('\t'),
    )
    .join('\n');
/** An engine that saw this table. */
const saw = (table: string): string =>
  `def words_of(picture):\n    return ${JSON.stringify(table)}\n`;

test('read: a picture one byte long or short is refused, and one of more points than the limit before it is looked at [SR-P4-005] [SR-P4-007]', () =>
  withReadChild(async ({ ask, sandbox, input }) => {
    const page = blank(300, 200);
    const other = (points: Buffer): Page => ({ ...page, points });
    for (const mode of ['read', 'orient'] as const) {
      for (const points of [
        page.points.subarray(1),
        Buffer.concat([page.points, Buffer.of(0xff)]),
        Buffer.alloc(0),
      ]) {
        assert.equal(verdict(await ask(other(points), mode)), 'picture_length');
      }
    }
    // The contract has no such request: the child holds to the limit by itself.
    writeFileSync(input, 'x');
    const picture = { width: 10_001, height: 10_000, channels: 3, dpi: 200 };
    const outcome = await sandbox.run(
      readChild(),
      {
        input: { path: input, request: { version: 1, mode: 'orient', picture } },
        limits: runLimits,
      },
      (outputDir) => readRun(outputDir, picture),
    );
    assert.equal(verdict(outcome), 'over_megapixels');
  }));

test('read: a picture with a side longer than the engine can count is refused, and none is said to have too few letters [SR-P4-007]', () =>
  withReadChild(async ({ ask }) => {
    for (const mode of ['read', 'orient'] as const) {
      assert.equal(verdict(await ask(blank(32_768, 10), mode)), 'engine_failed');
      assert.equal(verdict(await ask(blank(10, 32_768), mode)), 'engine_failed');
    }
    assert.equal(verdict(await ask(blank(32_767, 10))), 'read 0');
  }));

test('read: a page of more words than a page can have is refused, before and after a look for cards [SR-P4-005]', () =>
  withReadChild(async ({ folder }) => {
    const seen = async (count: number, first: string): Promise<string> => {
      const words = Array.from({ length: count }, (_, at) => ({ text: at === 0 ? first : 'A' }));
      const child = childWith(folder, saw(tableOf(words)));
      return withReadChild(async ({ ask }) => verdict(await ask(blank(1_000, 1_000))), { child });
    };
    assert.equal(await seen(12_000, 'A'), 'read 12000');
    // Within the count, and longer than the words file may be.
    assert.equal(await seen(20_000, 'A'), 'over_words');
    // The words are counted before they are looked at.
    const card = '9730340247634007';
    assert.equal(await seen(20_000, card), 'proposed card');
    assert.equal(await seen(20_001, card), 'over_words');
  }));

test('read: a word is kept as the engine tells it: one without a score has none, a long one is cut, and one without a text is no word [FR-P4-012]', () =>
  withReadChild(async ({ folder }) => {
    const long = 'x'.repeat(201);
    const child = childWith(
      folder,
      saw(
        [
          ['1', '1', '0', '0', '0', '0', '0', '0', '1000', '1000', '-1', ''].join('\t'),
          tableOf([
            { text: 'A', conf: '-1' },
            { text: ' ' },
            { text: '\u201cB\u00e9\u201d', conf: '87.654321' },
            { text: '.', conf: '100' },
            { text: long, conf: '12.3456' },
          ]),
        ].join('\n'),
      ),
    );
    await withReadChild(
      async ({ ask }) => {
        const { words: file, answer } = answered(await ask(blank(1_000, 1_000)));
        const line = { block: 1, paragraph: 1, line: 1 };
        const box = (left: number): object => ({ left, top: 0, width: 1, height: 1 });
        assert.deepEqual(file?.words, [
          { number: 1, text: 'A', box: box(0), confidence: 0, line },
          { number: 2, text: '\u201cB\u00e9\u201d', box: box(2), confidence: 0.877, line },
          { number: 3, text: '.', box: box(3), confidence: 1, line },
          { number: 4, text: 'x'.repeat(200), box: box(4), confidence: 0.123, line },
        ]);
        // By hand: (0 + 4 × 0.877 + 1 + 200 × 0.123) / 206 = 29.108 / 206 = 0.1413.
        assert.ok(answer.outcome === 'read');
        assert.equal(answer.meanConfidence, 0.141);
      },
      { child },
    );
  }));

test('read: the engine is told how many points of the picture are an inch [FR-P4-012]', () =>
  withReadChild(async ({ folder }) => {
    // In the place of the library, one that tells what it was given with the picture.
    const child = childWith(
      folder,
      `import true_engine
class Told:
    def __init__(self, **settings):
        pass
    def __enter__(self):
        return self
    def __exit__(self, *failed):
        pass
    def SetImageBytes(self, *picture):
        self.dpi = 0
    def SetSourceResolution(self, dpi):
        self.dpi = dpi
    def Recognize(self):
        return True
    def GetTSVText(self, page):
        return '\\t'.join(['5', '1', '1', '1', '1', '1', '0', '0', '1', '1', '90', str(self.dpi)])
    def DetectOrientationScript(self):
        return {'orient_deg': 0, 'orient_conf': self.dpi}
true_engine.PyTessBaseAPI = Told
`,
    );
    await withReadChild(
      async ({ ask }) => {
        for (const dpi of [200, 300]) {
          const { words } = answered(await ask(blank(100, 100), 'read', {}, dpi));
          assert.deepEqual(
            words?.words.map(({ text }) => text),
            [String(dpi)],
          );
          const { answer } = answered(await ask(blank(100, 100), 'orient', {}, dpi));
          assert.equal(answer.outcome === 'oriented' && answer.confidence, dpi);
        }
      },
      { child },
    );
  }));

test('read: a child that dies leaves no answer and the runner says so; an answer with a word outside the picture is answer_malformed [SR-P4-007]', () =>
  withReadChild(async ({ folder, root }) => {
    const ends = async (child: Child, page = blank(100, 100)): Promise<string> =>
      withReadChild(async ({ ask }) => verdict(await ask(page)), { child });
    // The file of words is there before the answer: it is none.
    const dies = 'import os\ndef words_of(picture):\n    os._exit(1)\n';
    assert.equal(await ends(childWith(folder, dies)), 'failed: crashed');
    const fails = 'def words_of(picture):\n    raise RuntimeError(picture.width)\n';
    assert.equal(await ends(childWith(folder, fails)), 'failed: crashed');
    const none = 'def words_of(picture):\n    return None\n';
    assert.equal(await ends(childWith(folder, none)), 'engine_failed');
    // It says that it ended well, and has said nothing.
    const silent = 'import os\ndef words_of(picture):\n    os._exit(0)\n';
    assert.equal(await ends(childWith(folder, silent)), 'failed: no_answer');

    const at = (left: number): string => [5, 1, 1, 1, 1, 1, left, 99, 1, 1, '90', 'A'].join('\t');
    assert.equal(await ends(childWith(folder, saw(at(99)))), 'read 1');
    assert.equal(await ends(childWith(folder, saw(at(100)))), 'failed: answer_malformed');
    assert.equal(await ends(childWith(folder, saw(at(-1)))), 'failed: answer_malformed');

    // A child without its models.
    const child = childWith(folder, '');
    rmSync(join(folder, 'other', 'models'), { recursive: true });
    assert.equal(await ends(child), 'failed: crashed');
    assert.deepEqual(readdirSync(root), []);
  }));

interface Ended {
  status: number | null;
  /** All that the child wrote to its two streams. */
  said: string;
  output: string[];
}

/** Starts the child as the runner does, with its two streams in files. */
function started(points: Buffer, request: string): Ended {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-page-read-'));
  try {
    const [input, output] = [join(folder, 'in'), join(folder, 'out')];
    mkdirSync(input);
    mkdirSync(output);
    writeFileSync(join(input, names.input), points);
    writeFileSync(join(input, names.request), request);
    const [program = '', ...words] = readChild().program;
    const { status, stdout, stderr } = spawnSync(program, [...words, input, output], {
      cwd: folder,
      env: {},
      encoding: 'utf8',
    });
    return { status, said: stdout + stderr, output: readdirSync(output).sort() };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('read: standard error is a file of zero length after every run; an exit code is all a failure says [SR-P4-028]', () => {
  const { page } = clean();
  const ends = (own: Page, request: unknown): Ended => started(own.points, JSON.stringify(request));
  const read = requestFor(page);
  // The engine speaks of its own accord on a blank page and on one with a side too long.
  assert.deepEqual(ends(page, read), {
    ...{ status: 0, said: '' },
    output: ['answer.json', 'words.json'],
  });
  const long = blank(40_000, 10);
  for (const own of [blank(), blank(1, 1), long]) {
    for (const mode of ['read', 'orient'] as const) {
      assert.deepEqual(ends(own, requestFor(own, mode)), {
        ...{ status: 0, said: '' },
        output: ['answer.json'],
      });
    }
  }
  // A refusal is an answer.
  assert.deepEqual(ends(blank(2, 2), read), { status: 0, said: '', output: ['answer.json'] });

  // A request that cannot be read.
  const { picture } = read;
  for (const wrong of [
    ...['', [], {}, null],
    { ...read, version: 2 },
    { ...read, mode: 'tilt' },
    { ...read, detect: undefined },
    { ...read, detect: null },
    { ...read, detect: 0 },
    { ...read, detect: '' },
    { ...read, picture: { ...picture, channels: 1 } },
    { ...read, picture: { ...picture, width: '1700' } },
    { ...read, picture: { ...picture, height: 0 } },
    { ...read, picture: { ...picture, dpi: undefined } },
  ]) {
    const seen = ends(page, wrong);
    assert.deepEqual(seen, { status: 2, said: '', output: [] }, JSON.stringify(wrong));
  }
  assert.deepEqual(started(page.points, '{'), { status: 2, said: '', output: [] });
});
