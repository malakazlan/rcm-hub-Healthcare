import type { Rectangle } from '@rcm/read-child-contract';

/** A picture in colour as the child is given it: red, green and blue, row by row. */
export interface Page {
  width: number;
  height: number;
  points: Buffer;
}

const glyphWidth = 7;

/** The letters of the tests, side by side: each has seven columns, and a space after it. */
const bands: [letters: string, rows: string[]][] = [
  [
    'ABCDEFGHI',
    [
      '  ###   ######   #####  ######  ####### #######  #####  ##   ##  ##### ',
      ' ## ##  ##   ## ##   ## ##   ## ##      ##      ##   ## ##   ##   ##   ',
      '##   ## ##   ## ##      ##   ## ##      ##      ##      ##   ##   ##   ',
      '##   ## ##   ## ##      ##   ## ##      ##      ##      ##   ##   ##   ',
      '##   ## ######  ##      ##   ## #####   #####   ##  ### #######   ##   ',
      '####### ##   ## ##      ##   ## ##      ##      ##   ## ##   ##   ##   ',
      '##   ## ##   ## ##      ##   ## ##      ##      ##   ## ##   ##   ##   ',
      '##   ## ##   ## ##   ## ##   ## ##      ##      ##   ## ##   ##   ##   ',
      '##   ## ######   #####  ######  ####### ##       #####  ##   ##  ##### ',
    ],
  ],
  [
    'JKLMNOPQR',
    [
      '     ## ##   ## ##      #     # ##   ##  #####  ######   #####  ######  ',
      '     ## ##  ##  ##      ##   ## ###  ## ##   ## ##   ## ##   ## ##   ## ',
      '     ## ## ##   ##      ### ### #### ## ##   ## ##   ## ##   ## ##   ## ',
      '     ## ####    ##      ####### ## #### ##   ## ##   ## ##   ## ##   ## ',
      '     ## ###     ##      ## # ## ##  ### ##   ## ######  ##   ## ######  ',
      '     ## ####    ##      ## # ## ##   ## ##   ## ##      ##   ## ## ##   ',
      '##   ## ## ##   ##      ##   ## ##   ## ##   ## ##      ## # ## ##  ##  ',
      '##   ## ##  ##  ##      ##   ## ##   ## ##   ## ##      ##  ##  ##   ## ',
      ' #####  ##   ## ####### ##   ## ##   ##  #####  ##       ### ## ##   ## ',
    ],
  ],
  [
    'STUVWXYZ0',
    [
      ' #####  ####### ##   ## ##   ## ##   ## ##   ## ##   ## #######   ###  ',
      '##   ##   ##    ##   ## ##   ## ##   ## ##   ## ##   ##      ##  ## ## ',
      '##        ##    ##   ## ##   ## ##   ##  ## ##   ## ##      ##  ##   ##',
      '##        ##    ##   ## ##   ## ##   ##   ###     ###      ##   ##   ##',
      ' #####    ##    ##   ## ##   ## ##   ##   ###     ##      ##    ##   ##',
      '     ##   ##    ##   ## ##   ## ## # ##   ###     ##     ##     ##   ##',
      '     ##   ##    ##   ##  ## ##  #######  ## ##    ##    ##      ##   ##',
      '##   ##   ##    ##   ##   ###   ### ### ##   ##   ##    ##       ## ## ',
      ' #####    ##     #####     #    ##   ## ##   ##   ##    #######   ###  ',
    ],
  ],
  [
    '123456789',
    [
      '   ##    #####   #####     ###  #######  #####  #######   ###    #####  ',
      '  ###   ##   ## ##   ##   ####  ##      ##      #######  ## ##  ##   ## ',
      ' ####        ##      ##  ## ##  ##      ##          ##   ## ##  ##   ## ',
      '   ##        ##      ## ##  ##  ######  ######      ##   ## ##  ##   ## ',
      '   ##       ##    ####  ##  ##       ## ##   ##    ##     ###    ###### ',
      '   ##      ##        ## #######      ## ##   ##    ##    ## ##       ## ',
      '   ##     ##         ##     ##       ## ##   ##   ##    ##   ##      ## ',
      '   ##    ##     ##   ##     ##  ##   ## ##   ##   ##    ##   ##      ## ',
      ' ###### #######  #####      ##   #####   #####    ##     #####   #####  ',
    ],
  ],
];

/** The inked cells of a letter: how far to the right and how far down. */
const cells = new Map(
  bands.flatMap(([letters, rows]) =>
    letters.split('').map((letter, at): [string, [number, number][]] => [
      letter,
      rows.flatMap((row, down) =>
        row
          .slice(at * (glyphWidth + 1), at * (glyphWidth + 1) + glyphWidth)
          .split('')
          .flatMap((cell, right): [number, number][] => (cell === '#' ? [[right, down]] : [])),
      ),
    ]),
  ),
);

/** A white page. Letter at 200 dots an inch, when no size is given. */
export const blank = (width = 1_700, height = 2_200): Page => ({
  width,
  height,
  points: Buffer.alloc(width * height * 3, 0xff),
});

/** Black over a rectangle. */
export function ink({ width: pageWidth, points }: Page, box: Rectangle): Rectangle {
  for (let row = box.top; row < box.top + box.height; row += 1) {
    const start = (row * pageWidth + box.left) * 3;
    points.fill(0, start, start + box.width * 3);
  }
  return box;
}

/** Writes a word and tells the bounds of its ink. A cell of a letter is `scale` points wide. */
export function write(page: Page, word: string, left: number, top: number, scale = 3): Rectangle {
  const drawn = word.split('').flatMap((letter, at) =>
    (cells.get(letter) ?? []).map(([right, down]) =>
      ink(page, {
        left: left + (at * (glyphWidth + 1) + right) * scale,
        top: top + down * scale,
        width: scale,
        height: scale,
      }),
    ),
  );
  return boundsOf(drawn);
}

export function boundsOf(boxes: Rectangle[]): Rectangle {
  const left = Math.min(...boxes.map((box) => box.left));
  const top = Math.min(...boxes.map((box) => box.top));
  return {
    left,
    top,
    width: Math.max(...boxes.map((box) => box.left + box.width)) - left,
    height: Math.max(...boxes.map((box) => box.top + box.height)) - top,
  };
}

/** The page turned clockwise by a quarter, once. */
export function turned({ width, height, points }: Page): Page {
  const other = blank(height, width);
  for (let row = 0; row < height; row += 1) {
    for (let at = 0; at < width; at += 1) {
      const from = (row * width + at) * 3;
      // The top row becomes the last column.
      points.copy(other.points, (at * height + height - 1 - row) * 3, from, from + 3);
    }
  }
  return other;
}

export const overlap = (one: Rectangle, other: Rectangle): number =>
  Math.max(
    0,
    Math.min(one.left + one.width, other.left + other.width) - Math.max(one.left, other.left),
  ) *
  Math.max(
    0,
    Math.min(one.top + one.height, other.top + other.height) - Math.max(one.top, other.top),
  );

const text = [
  'REMIT 4821 PAYMENT FOR CLAIM',
  'NUMBER 70356 CHECK DATE MARCH',
  'PATIENT ACCOUNT BALANCE 1947 DUE',
  'SERVICE CODE 99213 UNITS THREE',
  'ALLOWED AMOUNT 846 PAID 5302',
  'REASON WRITE OFF CONTRACT LIMIT',
  'APPEAL BEFORE JUNE 2027 WITH',
  'QUOTE BOX 6318 NEXT TIME',
];

/** Forty words of ours at known places. */
export const words = text.flatMap((line) => line.split(' '));

/** The page of the forty words, with the bounds of the ink of each. */
export function clean(): { page: Page; boxes: Rectangle[] } {
  const page = blank();
  const boxes = text.flatMap((line, at) => writeLine(page, line, 200, 200 + at * 90));
  return { page, boxes };
}

/** The words of a line, 36 points between them. */
export function writeLine(page: Page, line: string, left: number, top: number): Rectangle[] {
  let next = left;
  return line.split(' ').map((word) => {
    const at = next;
    next += word.length * (glyphWidth + 1) * 3 + 36;
    return write(page, word, at, top);
  });
}

/** A row of blocks with the height and the pitch of the glyphs of a bank line, if no other. */
export const glyphRow = (
  page: Page,
  { left = 300, top = 2_000, count = 30, height = 23, pitch = 25 } = {},
): Rectangle =>
  boundsOf(
    Array.from({ length: count }, (_, at) =>
      ink(page, { left: left + at * pitch, top, width: 14, height }),
    ),
  );

/**
 * Invented numbers of the length of a card's, each with a last digit that fits. No network gives
 * a number that begins with a 9.
 */
export const cards = [
  '9730 3402 4763 4007',
  '9322 0663 1711 6104',
  '9311 2022 7440 4661',
  '9244 2422 7133 7466',
  '9723 6374 4071 3606',
  '9323 6404 1162 0234',
  '9424 2730 4677 2721',
  '9347 1433 6623 2230',
  '9474 4632 4477 6264',
] as const;

/** The part of the points that is black, for a page of black and white. */
export const inkShareOf = ({ points }: Page): number =>
  points.reduce((dark, value) => dark + (value === 0 ? 1 : 0), 0) / points.length;
