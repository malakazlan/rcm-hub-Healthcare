import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  blanked,
  contrast,
  expanded,
  imageHash,
  movedByTurn,
  pictureOf,
  png,
  rawPictureHash,
  reduced,
  type Picture,
  type PictureError,
  type Rectangle,
} from './index.ts';
import { readPng } from './test-support/read-png.ts';

/** Six pictures, with their PNG and their hash as a program of another language made them. */
const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, '../vectors.json'), 'utf8'),
) as Vector[];
interface Vector {
  name: string;
  width: number;
  height: number;
  points: string;
  masks: Rectangle[];
  channels: 1 | 3;
  bits: 1 | 8;
  png: string;
  rawHash: string;
}

const fault =
  (reason: PictureError['reason']) =>
  (error: unknown): boolean =>
    (error as PictureError).reason === reason &&
    (error as PictureError).message === `picture.${reason}`;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** A picture whose points are these bytes, in rows of this width. */
const colour = (width: number, bytes: number[]): Picture =>
  pictureOf({ width, height: bytes.length / 3 / width, channels: 3 }, Uint8Array.from(bytes));
const greys = (width: number, values: number[]): Picture =>
  colour(
    width,
    values.flatMap((value) => [value, value, value]),
  );

test('picture: an answer whose file is one byte too long, one byte too short, or a PNG in the place of points is refused [ADR-009]', () => {
  const page = { width: 3, height: 2, channels: 3 } as const;
  const points = Uint8Array.from({ length: 18 }, (_, at) => at);
  assert.deepEqual(pictureOf(page, points), { ...page, bits: 8, points });
  for (const wrong of [
    new Uint8Array(19),
    new Uint8Array(17),
    new Uint8Array(0),
    png(pictureOf(page, points)),
  ]) {
    assert.throws(() => pictureOf(page, wrong), fault('length'), String(wrong.length));
  }
  for (const size of [
    [0, 10],
    [10, 0],
    [-1, -1],
    [1.5, 2],
    [NaN, 1],
    [10_001, 10_000],
  ]) {
    const [width = 0, height = 0] = size;
    assert.throws(
      () => pictureOf({ width, height, channels: 3 }, new Uint8Array(0)),
      fault('size'),
      size.join(),
    );
  }
  // One of 100 megapixels has the size, and lacks the bytes.
  assert.throws(
    () => pictureOf({ width: 10_000, height: 10_000, channels: 3 }, new Uint8Array(0)),
    fault('length'),
  );
});

test('picture: a blanked rectangle is bare paper, a rectangle outside the picture is refused, and the hash changes with the blanking [ADR-009, FR-P4-144]', () => {
  const picture = greys(4, [10, 11, 12, 13, 20, 21, 22, 23, 30, 31, 32, 33]);
  const before = hex(picture.points);
  const masked = blanked(picture, [{ left: 1, top: 1, width: 2, height: 2 }]);
  assert.deepEqual(masked, greys(4, [10, 11, 12, 13, 20, 255, 255, 23, 30, 255, 255, 33]));
  // The picture itself stays as it was.
  assert.equal(hex(picture.points), before);
  assert.notEqual(hex(rawPictureHash(masked)), hex(rawPictureHash(picture)));

  // Two that lie over each other, the first point, the last one, and the whole.
  assert.deepEqual(
    blanked(picture, [
      { left: 0, top: 0, width: 2, height: 1 },
      { left: 1, top: 0, width: 2, height: 2 },
      { left: 3, top: 2, width: 1, height: 1 },
    ]),
    greys(4, [255, 255, 255, 13, 20, 255, 255, 23, 30, 31, 32, 255]),
  );
  const all = { left: 0, top: 0, width: 4, height: 3 };
  assert.deepEqual(blanked(picture, [all]), greys(4, Array<number>(12).fill(255)));
  assert.deepEqual(blanked(picture, []), picture);

  // The same in the two forms that are stored.
  const grey = reduced(picture);
  const part = { left: 1, top: 1, width: 2, height: 2 };
  assert.deepEqual(expanded(blanked(grey, [part])), blanked(picture, [part]));
  const black = greys(9, Array<number>(18).fill(0));
  const across = { left: 6, top: 1, width: 3, height: 1 };
  assert.equal(reduced(black).bits, 1);
  assert.deepEqual(expanded(blanked(reduced(black), [across])), blanked(black, [across]));

  for (const wrong of [
    { width: 0 },
    { height: 0 },
    { width: -1 },
    { left: -1 },
    { top: -1 },
    { left: 1 },
    { top: 1 },
    { width: 5 },
    { height: 4 },
    { left: 0.5, width: 1 },
    { width: 1.5 },
    { height: NaN },
    { top: Infinity },
  ]) {
    // Refused also when it stands behind a good one.
    assert.throws(
      () => blanked(picture, [part, { ...all, ...wrong }]),
      fault('rectangle'),
      JSON.stringify(wrong),
    );
  }
});

test('picture: a page of two tones reduces to one bit, one of greys to one channel, one with a coloured point stays colour, and each reduction loses no point [ADR-010]', () => {
  const [white, black] = [255, 0];
  const cases: [Picture, 1 | 3, 1 | 8, string][] = [
    [greys(1, [white]), 1, 1, '80'],
    // A row that does not fill a byte, and one of more than a byte.
    [greys(3, [black, white, black, white, white, white]), 1, 1, '40e0'],
    [greys(9, [...Array<number>(8).fill(white), black]), 1, 1, 'ff00'],
    [greys(9, [...Array<number>(8).fill(black), white]), 1, 1, '0080'],
    [greys(2, [white, 254]), 1, 8, 'fffe'],
    [greys(2, [1, black]), 1, 8, '0100'],
    // One coloured point, at the end: in each of its three bytes.
    [colour(2, [0, 0, 0, 0, 0, 1]), 3, 8, '000000000001'],
    [colour(2, [0, 0, 0, 0, 1, 0]), 3, 8, '000000000100'],
    [colour(2, [0, 0, 0, 1, 0, 0]), 3, 8, '000000010000'],
  ];
  for (const [picture, channels, bits, stored] of cases) {
    const small = reduced(picture);
    const { width, height } = picture;
    const { points, ...form } = small;
    assert.deepEqual(form, { width, height, channels, bits });
    assert.equal(hex(points), stored);
    assert.deepEqual(expanded(small), picture);
    // What is reduced stays as it is.
    assert.deepEqual(reduced(small), small);
  }
});

test('picture: the PNG and the hash of a picture are those that another program makes [ADR-009] [FR-P4-081]', () => {
  assert.equal(vectors.length, 6);
  for (const vector of vectors) {
    const { name, width, height } = vector;
    const given = pictureOf({ width, height, channels: 3 }, Buffer.from(vector.points, 'hex'));
    const picture = reduced(blanked(given, vector.masks));
    assert.deepEqual([picture.channels, picture.bits], [vector.channels, vector.bits], name);
    assert.equal(hex(png(picture)), vector.png, name);
    assert.equal(hex(rawPictureHash(picture)), vector.rawHash, name);
  }
});

test('picture: a PNG holds every point of its picture and nothing else [ADR-009] [ADR-010]', () => {
  // Wider and higher than any vector, so that its rows go through the compression in parts.
  const some = (of: number[]): number[] =>
    Array.from({ length: 301 * 97 }, (_, at) => of[(at * at + (at >> 3)) % of.length] ?? 0);
  for (const picture of [
    greys(301, some([0, 255])),
    greys(301, some([0, 7, 255, 128])),
    colour(
      97,
      some([0, 7, 255, 128]).flatMap((value) => [value, 255 - value, 3]),
    ),
  ]) {
    const small = reduced(picture);
    assert.deepEqual(readPng(png(small)), {
      width: picture.width,
      height: picture.height,
      bits: small.bits,
      colourType: small.channels === 3 ? 2 : 0,
      rows: Buffer.from(small.points),
    });
  }
});

test('picture: the hash of a picture changes with one point and with its form [ADR-009] [FR-P4-081]', () => {
  const picture = greys(6, Array<number>(12).fill(9));
  const other = greys(6, [...Array<number>(11).fill(9), 8]);
  const hashes = [
    picture,
    other,
    // The same bytes in rows of another width, and in one byte a point.
    pictureOf({ width: 4, height: 3, channels: 3 }, picture.points),
    pictureOf({ width: 12, height: 1, channels: 3 }, picture.points),
    reduced(picture),
  ].map((one) => hex(rawPictureHash(one)));
  assert.equal(new Set(hashes).size, hashes.length);
  assert.equal(hex(rawPictureHash(greys(6, Array<number>(12).fill(9)))), hashes[0]);

  const encoded = png(picture);
  assert.equal(hex(imageHash(encoded)), createHash('sha256').update(encoded).digest('hex'));
  // By hand: the one of no bytes.
  assert.equal(
    hex(imageHash(new Uint8Array(0))),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
});

test('picture: a rectangle moves with the picture by each clockwise quarter turn, and lies over the same points after it [LD-F-37]', () => {
  // Of a picture of 10 by 6 points: 3 wide and 2 high, 1 from the left and 1 from the top.
  const area = { left: 1, top: 1, width: 3, height: 2 };
  assert.deepEqual(movedByTurn(area, 0, 10, 6), area);
  assert.deepEqual(movedByTurn(area, 90, 10, 6), { left: 3, top: 1, width: 2, height: 3 });
  assert.deepEqual(movedByTurn(area, 180, 10, 6), { left: 6, top: 3, width: 3, height: 2 });
  assert.deepEqual(movedByTurn(area, 270, 10, 6), { left: 1, top: 6, width: 2, height: 3 });
  // The whole of a picture is the whole of it after a turn, and so is a point in a corner.
  const all = { left: 0, top: 0, width: 10, height: 6 };
  assert.deepEqual(movedByTurn(all, 90, 10, 6), { left: 0, top: 0, width: 6, height: 10 });
  assert.deepEqual(movedByTurn(all, 180, 10, 6), all);
  const corner = { left: 0, top: 0, width: 1, height: 1 };
  assert.deepEqual(
    ([90, 180, 270] as const).map((turn) => movedByTurn(corner, turn, 10, 6)),
    [
      { left: 5, top: 0, width: 1, height: 1 },
      { left: 9, top: 5, width: 1, height: 1 },
      { left: 0, top: 9, width: 1, height: 1 },
    ],
  );
  for (const wrong of [
    { ...area, left: 8 },
    { ...area, top: 5 },
    { ...area, left: -1 },
    { ...area, width: 0 },
    { ...area, height: 1.5 },
  ]) {
    assert.throws(() => movedByTurn(wrong, 90, 10, 6), fault('rectangle'), JSON.stringify(wrong));
  }
});

test('picture: the contrast of an area is that of its light points to its dark ones by their luminance, and none where either are missing [FR-P4-072]', () => {
  type Colour = [number, number, number];
  const [white, black]: [Colour, Colour] = [
    [255, 255, 255],
    [0, 0, 0],
  ];
  const row = (...colours: Colour[]): Picture =>
    pictureOf({ width: colours.length, height: 1, channels: 3 }, Uint8Array.from(colours.flat()));
  const of = (...colours: Colour[]): number | null =>
    contrast(row(...colours), { left: 0, top: 0, width: colours.length, height: 1 });
  const near = (found: number | null, expected: number): void => {
    assert.ok(found !== null && Math.abs(found - expected) < 0.01, String(found));
  };
  // By hand from the standard: white is 1, black 0, a grey of 127 is 0.2122, one of 190 is
  // 0.5149 and pure red is 0.2126.
  near(of(white, black), 1.05 / 0.05);
  near(of(white, white, white, black), 21);
  near(of(white, [127, 127, 127]), 1.05 / 0.2622);
  near(of([190, 190, 190], [127, 127, 127]), 0.5649 / 0.2622);
  near(of(white, [255, 0, 0]), 1.05 / 0.2626);
  // Dark is what the reader takes for ink: a mean of the three under 128. Pure green is, and has
  // 0.7152; yellow is not, and has 0.9278; pure blue is, and has 0.0722.
  near(of(white, [0, 255, 0]), 1.05 / 0.7652);
  near(of([255, 255, 0], [0, 0, 255]), 0.9778 / 0.1222);
  near(of(white, [127, 128, 128]), 1.05 / 0.2651);
  // The mean of the luminances, not the luminance of the mean.
  near(of(white, [190, 190, 190], black), (0.05 + (1 + 0.5149) / 2) / 0.05);
  near(of(white, black, [127, 127, 127]), 1.05 / (0.05 + 0.2122 / 2));
  // The first grey that is light is 128: beside white it is no sign, as white on white is none.
  assert.equal(of(white, [128, 128, 128]), null);
  assert.equal(of(white, white), null);
  assert.equal(of(black, black), null);

  // Only the points of the area count, in each form that a picture has.
  const six = pictureOf(
    { width: 3, height: 2, channels: 3 },
    Uint8Array.from([white, white, black, black, white, white].flat()),
  );
  for (const picture of [six, reduced(six)]) {
    assert.equal(contrast(picture, { left: 0, top: 0, width: 2, height: 1 }), null);
    near(contrast(picture, { left: 0, top: 0, width: 1, height: 2 }), 21);
    near(contrast(picture, { left: 1, top: 0, width: 2, height: 1 }), 21);
    assert.equal(contrast(picture, { left: 1, top: 1, width: 2, height: 1 }), null);
  }
  assert.throws(() => contrast(six, { left: 2, top: 0, width: 2, height: 1 }), fault('rectangle'));
});
