import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { names, pageFile, type PageKind } from '@rcm/page-child-contract';
import { MARKER } from '@rcm/synthetic';
import {
  jpeg,
  lockedBy,
  pageDrawChild,
  pdf,
  png,
  readPages,
  seeded,
  tiff,
  verdict,
  withPageChild,
} from './index.ts';

const survey = (kind: PageKind) => ({ version: 1, mode: 'survey', kind }) as const;
const draw = (kind: PageKind, ...numbers: number[]) => ({
  version: 1 as const,
  mode: 'draw' as const,
  kind,
  pages: numbers.map((number) => ({ number, turn: 0 as const, tilt: 0 })),
});
const page = { box: '0 0 72 72' };
const grey = png({ width: 2, height: 1, colourType: 0, rows: [[1, 2]] });
const frame = { width: 8, height: 1, data: Buffer.of(0xff) };

/** The bytes with one of them changed, which stands so far behind a word of the file. */
function changed(bytes: Buffer, word: string, behind: number): Buffer {
  const copy = Buffer.from(bytes);
  const at = copy.indexOf(word) + behind;
  copy.writeUInt8(copy.readUInt8(at) ^ 1, at);
  return copy;
}

test('page child: a damaged PDF, a password, a kind that is not what the request says and a cut answer each refuse, never draw [SR-P4-007]', () =>
  withPageChild(async ({ ask }) => {
    const whole = pdf({ pages: [page, page, page] });
    const locked = pdf({ pages: [page], trailer: lockedBy(MARKER) });
    const photo = jpeg({ blocks: [[[1, 128, 128]], [[2, 128, 128]]] });
    const four = { width: 1, height: 1, data: Buffer.alloc(4), bits: 32 as const };
    const cases: [string, PageKind, Buffer][] = [
      ['broken', 'pdf', whole.subarray(0, whole.length / 2)],
      ['broken', 'pdf', Buffer.from('%PDF-1.4\n')],
      ['broken', 'pdf', pdf({ pages: [] })],
      ['password_protected', 'pdf', locked],
      ['kind_mismatch', 'pdf', grey],
      ['kind_mismatch', 'png', whole],
      ['kind_mismatch', 'tiff', photo],
      ['kind_mismatch', 'jpeg', tiff([frame])],
      ['kind_mismatch', 'pdf', Buffer.alloc(0)],
      ['kind_mismatch', 'pdf', Buffer.concat([Buffer.from('\n'), whole])],
      // The sum of a chunk that is wrong: of the header, and of the data.
      ['broken 1', 'png', changed(grey, 'IHDR', 17)],
      ['broken 1', 'png', changed(grey, 'IEND', -6)],
      ['broken 1', 'png', grey.subarray(0, 60)],
      ['broken 1', 'jpeg', photo.subarray(0, 60)],
      // A frame that would stand past the end of the file.
      ['broken 2', 'tiff', tiff([frame], 5_000)],
      // Points of numbers without a brightness that is white.
      ['broken 1', 'tiff', tiff([{ ...four, sampleFormat: 2 }])],
      ['broken 1', 'tiff', tiff([{ ...four, sampleFormat: 3 }])],
    ];
    for (const [expected, kind, bytes] of cases) {
      for (const request of [survey(kind), draw(kind, 1)]) {
        const text = `${expected} (${kind}, ${request.mode})`;
        assert.equal(verdict(await ask(bytes, request)), expected, text);
      }
    }
    // A page tree that names no page, objects that are not there, or itself by one wrong digit.
    for (const tree of [
      pdf({ pages: [page], kids: '' }),
      pdf({ pages: [page], kids: '9 0 R 8 0 R' }),
      changed(pdf({ pages: [page] }), '/Kids[', 6),
    ]) {
      assert.equal(verdict(await ask(tree, survey('pdf'))), 'broken');
      assert.equal(verdict(await ask(tree, draw('pdf', 1))), 'broken 1');
    }
    // What only the drawing sees: points that are missing.
    assert.equal(
      verdict(await ask(photo.subarray(0, photo.length - 5), draw('jpeg', 1))),
      'broken 1',
    );
    const past = tiff([frame, { ...frame, offset: 5_000 }]);
    assert.equal(verdict(await ask(past, draw('tiff', 1, 2))), 'broken 2');
    // A page that is not there.
    assert.equal(verdict(await ask(whole, draw('pdf', 1, 5))), 'page_missing 5');
    assert.equal(verdict(await ask(tiff([frame]), draw('tiff', 2))), 'page_missing 2');
    assert.equal(verdict(await ask(grey, draw('png', 2))), 'page_missing 2');
    assert.equal(verdict(await ask(photo, draw('jpeg', 2))), 'page_missing 2');
  }));

test('page child: an answer that names a page without its file, or with another one, is no answer [SR-P4-007] [ADR-009]', async () => {
  const output = mkdtempSync(join(tmpdir(), 'rcm-page-answer-'));
  try {
    const drawnPage = { number: 1, width: 2, height: 1, channels: 3, bytes: 6 };
    const answer = {
      version: 1,
      outcome: 'drawn',
      pages: [drawnPage],
      drawingVersion: 'pd1-pdfium1-pil1',
    };
    const path = join(output, pageFile(1));
    mkdirSync(join(output, names.pages));
    const answers = (value: unknown): void => {
      writeFileSync(join(output, names.answer), JSON.stringify(value));
    };
    answers(answer);
    writeFileSync(path, Buffer.alloc(6));
    assert.equal((await readPages(output)).pictures.length, 1);
    for (const length of [5, 7]) {
      writeFileSync(path, Buffer.alloc(length));
      await assert.rejects(readPages(output), { message: 'page_file' });
    }
    rmSync(path);
    await assert.rejects(readPages(output), { code: 'ENOENT' });
    // A link could lead to any file of the runner. This one is as long as the page is.
    writeFileSync(join(output, 'aaa'), Buffer.alloc(6));
    symlinkSync('../aaa', path);
    await assert.rejects(readPages(output), { message: 'page_file' });
    rmSync(path);
    writeFileSync(path, Buffer.alloc(6));
    answers({ ...answer, pages: [{ ...drawnPage, number: 2 }] });
    await assert.rejects(readPages(output), { code: 'ENOENT' });
    writeFileSync(join(output, names.answer), JSON.stringify(answer).slice(0, -9));
    await assert.rejects(readPages(output), SyntaxError);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

/** Runs the child as a program, without a sandbox, to read its code and both its streams. */
function started(
  bytes: Buffer,
  request: string,
  prepare: (output: string) => void = () => undefined,
): { status: number | null; said: string; output: string[] } {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-page-code-'));
  try {
    const [input, output] = [join(folder, 'in'), join(folder, 'out')];
    mkdirSync(input);
    mkdirSync(output);
    writeFileSync(join(input, names.input), bytes);
    writeFileSync(join(input, names.request), request);
    prepare(output);
    const [program = '', ...words] = pageDrawChild().program;
    const { status, stdout, stderr } = spawnSync(program, [...words, input, output], {
      env: {},
      encoding: 'utf8',
    });
    const answer = join(output, names.answer);
    const text = existsSync(answer) ? readFileSync(answer, 'utf8') : '';
    return { status, said: stdout + stderr + text, output: readdirSync(output).sort() };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('page child: it ends with a code and says nothing on its streams [SR-P4-028] [SR-P4-007]', () => {
  const one = pdf({ pages: [page] });
  const ends = (...run: Parameters<typeof started>): object => {
    const { said, ...rest } = started(...run);
    assert.equal(said.includes('Traceback'), false);
    return { ...rest, spoke: said !== '' && !said.startsWith('{"version":1') };
  };
  const quiet = { spoke: false };
  const request = JSON.stringify(draw('pdf', 1));
  assert.deepEqual(ends(one, request), { status: 0, output: ['answer.json', 'pages'], ...quiet });
  const surveys = JSON.stringify(survey('pdf'));
  assert.deepEqual(ends(one, surveys), { status: 0, output: ['answer.json'], ...quiet });
  // A refusal is an answer.
  assert.deepEqual(ends(grey, surveys), { status: 0, output: ['answer.json'], ...quiet });
  assert.deepEqual(ends(one.subarray(0, 60), surveys), {
    ...{ status: 0, output: ['answer.json'] },
    ...quiet,
  });
  // A request that cannot be read.
  for (const wrong of [
    ...['', '{', '[]', '{}', 'null'],
    JSON.stringify({ ...survey('pdf'), version: 2 }),
    JSON.stringify({ ...survey('pdf'), mode: 'read' }),
    JSON.stringify({ ...survey('pdf'), kind: 'zip' }),
    JSON.stringify({ ...draw('pdf', 1), pages: [{ number: 1 }] }),
    JSON.stringify({ ...draw('pdf'), pages: 'x' }),
  ]) {
    assert.deepEqual(ends(one, wrong), { status: 2, output: [], ...quiet }, wrong);
  }
  // A file where the points of the page would go: nothing is written over.
  const clash = (output: string): void => {
    mkdirSync(join(output, names.pages));
    writeFileSync(join(output, pageFile(1)), 'x');
  };
  assert.deepEqual(ends(one, request, clash), { status: 1, output: ['pages'], ...quiet });
  const empty = (output: string): void => {
    mkdirSync(join(output, names.pages));
  };
  assert.deepEqual(ends(one, request, empty), {
    ...{ status: 0, output: ['answer.json', 'pages'] },
    ...quiet,
  });
});

test('page child: the words of every refusal and every error of the runner are of the closed lists, and a scan of the test output finds no seeded name [SR-P4-028]', () =>
  withPageChild(async ({ ask, input }) => {
    const { givenName = '', familyName = '', memberNumber = '' } = seeded ?? {};
    assert.ok(input.includes(memberNumber) && input.includes(familyName));
    // The person stands in the file too: in its words, its text and what it says of itself.
    const person = `${givenName} ${familyName} ${memberNumber}`;
    const holds = {
      pages: [{ content: `BT /F 9 Tf (${person}) Tj ET` }],
      catalogue: `/Title(${person})`,
    };
    const good = pdf(holds);
    const outcomes = [
      await ask(good, survey('pdf')),
      await ask(good, draw('pdf', 1)),
      await ask(good, draw('pdf', 2)),
      await ask(good.subarray(0, good.length - 200), survey('pdf')),
      await ask(good, survey('png')),
      await ask(pdf({ ...holds, trailer: lockedBy(memberNumber) }), survey('pdf')),
      // The runner's own: no time, no room for the points and none for the answer.
      await ask(good, survey('pdf'), { seconds: 0.001 }),
      await ask(good, draw('pdf', 1), { outputBytes: 100 }),
      await ask(good, draw('pdf', 1), { answerBytes: 1 }),
    ];
    const said = outcomes.map(verdict);
    assert.deepEqual(said, [
      'surveyed 200x400',
      'drawn 1',
      'page_missing 2',
      'broken',
      'kind_mismatch',
      'password_protected',
      'failed: timed_out',
      'failed: crashed',
      'failed: answer_too_large',
    ]);
    const output = outcomes.map((outcome) =>
      JSON.stringify(outcome.ok ? [outcome.answer.answer, outcome.answer.text] : outcome),
    );
    const scan = join(import.meta.dirname, '../../../tools/scan/main.ts');
    const scanned = (text: string): number | null =>
      spawnSync(process.execPath, [scan, givenName, familyName, memberNumber], { input: text })
        .status;
    assert.equal(scanned(`${output.join('\n')}\n${said.join('\n')}`), 0);
    // The same scan finds the person where one is.
    assert.equal(scanned(input), 1);
  }));
