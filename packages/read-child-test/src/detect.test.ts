import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Proposal, Rectangle } from '@rcm/read-child-contract';
import {
  answered,
  blank,
  boundsOf,
  cards,
  childWith,
  glyphRow,
  overlap,
  verdict,
  withReadChild,
  write,
  writeLine,
  type Asked,
  type Page,
} from './index.ts';

const proposalsOf = ({ answer }: Asked): Proposal[] =>
  answer.outcome === 'proposed' ? answer.proposals : [];
const holds = (area: Rectangle, box: Rectangle): boolean =>
  overlap(area, box) === box.width * box.height;

/** A page with a line that holds the number of a card, and one below it. */
function cardPage(): { page: Page; box: Rectangle } {
  const page = blank();
  const line = writeLine(page, `PAY WITH ${cards[0]} TODAY`, 200, 400);
  writeLine(page, 'THANK YOU', 200, 600);
  return { page, box: boundsOf(line.slice(2, -1)) };
}

test('read: a page with a card number answers one proposal with its kind and area, writes no words file, and a scan of the output finds no digit of the number [FR-P4-141]', () =>
  withReadChild(async ({ ask }) => {
    const { page, box } = cardPage();
    const asked = answered(await ask(page));
    const [proposal, ...others] = proposalsOf(asked);
    assert.deepEqual(others, []);
    assert.equal(proposal?.kind, 'card');
    // The four groups, with the height of a word around them, and no other word.
    assert.deepEqual(proposal.area, {
      left: box.left - box.height,
      top: box.top - box.height,
      width: box.width + 2 * box.height,
      height: 3 * box.height,
    });
    assert.deepEqual(asked.files, ['answer.json']);

    const scan = join(import.meta.dirname, '../../../tools/scan/main.ts');
    const groups = cards[0].split(' ');
    const scanned = (text: string): number | null =>
      spawnSync(process.execPath, [scan, ...groups], { input: text }).status;
    assert.equal(
      scanned(JSON.stringify([asked, verdict({ ok: true, answer: asked, elapsedMs: 0 })])),
      0,
    );

    // It is the look for cards that keeps the number back: the engine reads it.
    const plain = answered(await ask(page, 'undetected'));
    const texts = plain.words?.words.map(({ text }) => text) ?? [];
    assert.ok(
      groups.every((group) => texts.includes(group)),
      texts.join(),
    );
    assert.equal(scanned(plain.wordsText ?? ''), 1);
  }));

test('read: a cheque is proposed by its bank line from the row to the foot of the page, and only in the bottom quarter [FR-P4-141]', () =>
  withReadChild(async ({ ask }) => {
    const page = (row?: { top?: number; count?: number }): Page => {
      const own = blank();
      writeLine(own, 'PAY TO THE ORDER OF', 200, 400);
      if (row) glyphRow(own, row);
      return own;
    };
    const cheque = answered(await ask(page({})));
    // The row is 23 points high: as much above it, the whole width, and down to the foot.
    const area = { left: 0, top: 1_977, width: 1_700, height: 223 };
    assert.deepEqual(proposalsOf(cheque), [{ kind: 'cheque', area }]);
    assert.deepEqual(cheque.files, ['answer.json']);

    assert.equal(verdict(await ask(page({}), 'undetected')).startsWith('read '), true);
    for (const other of [undefined, { top: 300 }, { count: 19 }]) {
      const outcome = verdict(await ask(page(other)));
      assert.ok(outcome.startsWith('read '), `${JSON.stringify(other)}: ${outcome}`);
    }
    // The first row of the bottom quarter, by hand: three quarters of 2,200.
    assert.equal(verdict(await ask(page({ top: 1_650, count: 20 }))), 'proposed cheque');
    assert.match(verdict(await ask(page({ top: 1_649, count: 20 }))), /^read /);
    // At 100 dots an inch the same row is one of glyphs twice as large as those of a cheque.
    assert.match(verdict(await ask(page({}), 'read', {}, 100)), /^read /);
  }));

/** The table of the engine for lines of words, each word 100 points wide and 20 high. */
const tableOf = (...lines: string[][]): string =>
  lines
    .flatMap((words, line) =>
      words.map((text, at) =>
        [5, 1, 1, 1, line + 1, at + 1, at * 110, 100 + line * 40, 100, 20, '90.5', text].join('\t'),
      ),
    )
    .join('\n');

/** An engine that saw these lines. */
const saw = (...lines: string[][]): string =>
  `def words_of(picture):\n    return ${JSON.stringify(tableOf(...lines))}\n`;

test('read: the number of a bank in the bottom quarter is a cheque too: nine digits of which the last fits [FR-P4-141]', () =>
  withReadChild(async ({ ask, folder }) => {
    const page = (digits: string, top: number): Page => {
      const own = blank();
      writeLine(own, 'PAY TO THE ORDER OF', 200, 400);
      write(own, digits, 300, top);
      return own;
    };
    // By hand: 3 x (4+1+4) + 7 x (8+1+7) + (2+9+0) = 150, and with a 5 at the end 155. No bank
    // has a number that begins with 48.
    const low = answered(await ask(page('482119470', 2_000)));
    assert.deepEqual(proposalsOf(low), [
      { kind: 'cheque', area: { left: 0, top: 2_000, width: 1_700, height: 200 } },
    ]);
    assert.equal(verdict(await ask(page('482119470', 1_000))), 'read 6');

    // The one line of the engine begins in the bottom quarter of a page 130 points high. By
    // hand: 3 x 4 + 7 x 4 = 40 and 3 x 1 + 7 x 1 + 0 = 10 fit, for the places of the digits.
    for (const [text, expected] of [
      ['482119470', 'proposed cheque'],
      ['440000000', 'proposed cheque'],
      ['000110000', 'proposed cheque'],
      ['000000110', 'proposed cheque'],
      ['400000008', 'proposed cheque'],
      ['482119475', 'read 1'],
      ['404000000', 'read 1'],
      ['48211947', 'read 1'],
      ['4821194700', 'read 1'],
      ['800-555-0100', 'read 1'],
      ['A482119470', 'read 1'],
    ] as const) {
      const child = childWith(folder, saw([text]));
      const outcome = await withReadChild(({ ask: own }) => own(blank(1_000, 130)), { child });
      assert.equal(verdict(outcome), expected, text);
    }
  }));

test('read: a card and a cheque on one page are two proposals, and nine cards are eight, the last two in one [FR-P4-141]', () =>
  withReadChild(async ({ ask, folder }) => {
    const { page: both, box } = cardPage();
    glyphRow(both);
    const two = proposalsOf(answered(await ask(both)));
    assert.deepEqual(
      two.map(({ kind }) => kind),
      ['card', 'cheque'],
    );
    assert.ok(two[0] && holds(two[0].area, box));

    const child = childWith(folder, saw(...cards.map((number) => number.split(' '))));
    await withReadChild(
      async ({ ask: askNine }) => {
        const page = blank();
        const eight = proposalsOf(answered(await askNine(page)));
        // By hand: the lines are 40 points apart and their words 20 high, 430 points together.
        const area = (line: number, height = 60): object => ({
          kind: 'card',
          area: { left: 0, top: 80 + line * 40, width: 450, height },
        });
        assert.deepEqual(eight, [...[0, 1, 2, 3, 4, 5, 6].map((line) => area(line)), area(7, 100)]);

        // Beside a cheque there is room for seven: the areas put together are of cards.
        glyphRow(page);
        const full = proposalsOf(answered(await askNine(page)));
        assert.deepEqual(full, [
          ...[0, 1, 2, 3, 4, 5].map((line) => area(line)),
          area(6, 140),
          { kind: 'cheque', area: { left: 0, top: 1_977, width: 1_700, height: 223 } },
        ]);
      },
      { child },
    );
  }));

test('read: the area of a card ends where the picture ends [FR-P4-141]', () =>
  withReadChild(async ({ folder }) => {
    const child = childWith(folder, saw(cards[0].split(' ')));
    await withReadChild(
      async ({ ask }) => {
        // By hand: the last word ends at 430 and 120, and there is no height of a word beyond.
        assert.deepEqual(proposalsOf(answered(await ask(blank(430, 120)))), [
          { kind: 'card', area: { left: 0, top: 80, width: 430, height: 40 } },
        ]);
      },
      { child },
    );
  }));

test('read: which rows of ink in the bottom quarter are a bank line [FR-P4-141]', () =>
  withReadChild(async ({ folder }) => {
    const row =
      (own: Parameters<typeof glyphRow>[1]) =>
      (page: Page): void => {
        glyphRow(page, own);
      };
    /** Two rows of ten with every second place empty, one of them lower than the other. */
    const uneven =
      (lower: number) =>
      (page: Page): void => {
        glyphRow(page, { count: 10, pitch: 50 });
        glyphRow(page, { count: 10, pitch: 50, left: 325, top: 2_000 + lower });
      };
    /** Rows of these lengths on one line, with 40 points between the last of one and the next. */
    const parted =
      (...counts: number[]) =>
      (page: Page): void => {
        let left = 100;
        for (const count of counts) {
          glyphRow(page, { left, count });
          left += (count - 1) * 25 + 40;
        }
      };
    const cases: [seen: string, draw: (page: Page) => void, isCheque: boolean, dpi?: number][] = [
      ['19 points high', row({ height: 19 }), false],
      ['20 points high', row({ height: 20 }), true],
      ['26 points high', row({ height: 26 }), true],
      ['27 points high', row({ height: 27 }), false],
      ['a pitch of 22', row({ pitch: 22 }), false],
      ['a pitch of 23', row({ pitch: 23 }), true],
      ['a pitch of 27', row({ pitch: 27 }), true],
      ['a pitch of 28', row({ pitch: 28 }), false],
      ['middles 6 points apart', uneven(6), true],
      ['middles 7 points apart', uneven(7), false],
      ['20 glyphs with 18 even gaps', parted(10, 10), true],
      ['20 glyphs with 17 even gaps', parted(7, 7, 6), false],
      ['19 glyphs with 18 even gaps', parted(19), false],
      ['twice the size at 400 dots an inch', row({ height: 46, pitch: 50 }), true, 400],
      ['the same size at 400 dots an inch', row({}), false, 400],
    ];
    const child = childWith(folder, saw());
    await withReadChild(
      async ({ ask }) => {
        const seen: [string, string][] = [];
        for (const [name, draw, , dpi] of cases) {
          const page = blank(1_900, 2_200);
          draw(page);
          seen.push([name, verdict(await ask(page, 'read', {}, dpi))]);
        }
        assert.deepEqual(
          seen,
          cases.map(([name, , isCheque]) => [name, isCheque ? 'proposed cheque' : 'read 0']),
        );
      },
      { child },
    );
  }));

test('read: which words of one line are the number of a card [FR-P4-141]', () =>
  withReadChild(async ({ folder }) => {
    const cases: [seen: string, lines: string[][], proposed: number][] = [
      // By hand: 9+7+6+0+6+4+0+2+8+7+3+3+8+0+0+7 = 70 fits and 69 does not, and so do
      // 9+1 = 10 and 9+9 = 18.
      ['16 digits', [['9730340247634007']], 1],
      ['16 digits that do not fit', [['9730340247634006']], 0],
      ['13 digits', [['9000000000001']], 1],
      ['13 digits that do not fit', [['9000000000009']], 0],
      ['zeros, 13 of them', [['0000000000000']], 1],
      ['zeros, 12 of them', [['000000000000']], 0],
      ['zeros, 19 of them', [['0000000000000000000']], 1],
      ['zeros, 20 of them', [['00000000000000000000']], 0],
      ['in groups', [['9730', '3402', '4763', '4007']], 1],
      ['with hyphens', [['9730-3402-4763-4007']], 1],
      ['with dashes', [['9730\u20133402', '-', '4763\u22124007']], 1],
      ['dots between the groups', [['9730.3402.4763.4007']], 0],
      ['slashes between the groups', [['9730/3402/4763/4007']], 0],
      ['in brackets', [['(9730', '3402', '4763', '4007)']], 1],
      ['a comma after the last group', [['9730', '3402', '4763', '4007,']], 1],
      ['a dot after it', [['9730', '3402', '4763', '4007.']], 1],
      ['a semicolon after it', [['9730', '3402', '4763', '4007;']], 1],
      ['a colon after it', [['9730340247634007:']], 1],
      ['two dots after it', [['9730340247634007..']], 0],
      ['two brackets before it', [['((9730340247634007']], 0],
      // Its amounts without their dots are 16 digits that fit.
      [
        'a line of a remittance',
        [['08/24/2026', '99213', '1', '169.61', '51.36', '11.22', '14.11', '69.87']],
        0,
      ],
      ['a letter among them', [['9730', '3402', 'X', '4763', '4007']], 0],
      ['a letter in a group', [['9730', '3402', '4763', '4007A']], 0],
      [
        'two lines',
        [
          ['9730', '3402'],
          ['4763', '4007'],
        ],
        0,
      ],
      ['two numbers', [['9730340247634007', 'OR', '9730340247634007']], 2],
      ['two numbers side by side', [['9730340247634007', '9730340247634007']], 2],
      ['words around it', [['CARD', '9730', '3402', '4763', '4007', 'EXPIRES']], 1],
      ['a comma', [['9730,3402,4763,4007']], 0],
      ['other digits', [['\u0669730340247634007']], 0],
    ];
    const seen: Record<string, string> = {};
    for (const [name, lines] of cases) {
      const child = childWith(folder, saw(...lines));
      await withReadChild(
        async ({ ask }) => {
          seen[name] = verdict(await ask(blank(1_000, 1_000)));
        },
        { child },
      );
    }
    assert.deepEqual(
      seen,
      Object.fromEntries(
        cases.map(([name, lines, count]) => [
          name,
          count === 0
            ? `read ${String(lines.flat().length)}`
            : `proposed ${Array(count).fill('card').join(' ')}`,
        ]),
      ),
    );
  }));
