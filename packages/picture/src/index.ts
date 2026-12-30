import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

/** In points of the picture, from its upper left corner. */
export interface Rectangle {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Points row by row, from the top: red, green and blue in a byte each, or a grey in one byte,
 * or eight points in a byte, the first in its highest bit and white set, each row filled up
 * with zeros to a whole byte.
 */
export interface Picture {
  width: number;
  height: number;
  channels: 1 | 3;
  bits: 1 | 8;
  points: Uint8Array;
}

export class PictureError extends Error {
  readonly reason: 'length' | 'size' | 'rectangle';

  constructor(reason: 'length' | 'size' | 'rectangle') {
    super(`picture.${reason}`);
    this.reason = reason;
  }
}

/** The most points of one picture. */
const mostPoints = 100_000_000;
const white = 255;

/** The points of a page as the child wrote them, when they are as many as its size says. */
export function pictureOf(
  { width, height, channels }: { width: number; height: number; channels: 3 },
  bytes: Uint8Array,
): Picture {
  const isSide = (side: number): boolean => Number.isSafeInteger(side) && side >= 1;
  if (!isSide(width) || !isSide(height) || width * height > mostPoints) {
    throw new PictureError('size');
  }
  if (bytes.length !== width * height * channels) throw new PictureError('length');
  return { width, height, channels, bits: 8, points: bytes };
}

/** A copy of the picture that is white under each rectangle. */
export function blanked(picture: Picture, masks: readonly Rectangle[]): Picture {
  if (!masks.every((mask) => liesIn(picture, mask))) throw new PictureError('rectangle');
  const points = Uint8Array.from(picture.points);
  const { channels, bits } = picture;
  const rowBytes = bytesOfRow(picture);
  for (const { left, top, width, height } of masks) {
    for (let row = top * rowBytes; row < (top + height) * rowBytes; row += rowBytes) {
      if (bits === 8) {
        points.fill(white, row + left * channels, row + (left + width) * channels);
      } else {
        for (let at = left; at < left + width; at += 1) setWhite(points, row, at);
      }
    }
  }
  return { ...picture, points };
}

function liesIn(
  picture: Pick<Picture, 'width' | 'height'>,
  { left, top, width, height }: Rectangle,
): boolean {
  return (
    [left, top, width, height].every((value) => Number.isSafeInteger(value)) &&
    left >= 0 &&
    top >= 0 &&
    width >= 1 &&
    height >= 1 &&
    left + width <= picture.width &&
    top + height <= picture.height
  );
}

/**
 * Where a rectangle of a picture of this width and height lies once the picture is turned,
 * clockwise by so many degrees.
 */
export function movedByTurn(
  area: Rectangle,
  turn: 0 | 90 | 180 | 270,
  width: number,
  height: number,
): Rectangle {
  if (!liesIn({ width, height }, area)) throw new PictureError('rectangle');
  const right = width - area.left - area.width;
  const below = height - area.top - area.height;
  const onItsSide = { width: area.height, height: area.width };
  switch (turn) {
    case 0:
      return area;
    case 90:
      return { left: below, top: area.left, ...onItsSide };
    case 180:
      return { ...area, left: right, top: below };
    case 270:
      return { left: area.top, top: right, ...onItsSide };
  }
}

/** A point is dark when the mean of its red, green and blue is under this, as for the reader. */
const dark = 128;
/** The luminance of each brightness of a channel, by the standard of the colours (sRGB). */
const luminances = Float64Array.from({ length: 256 }, (_, value) => {
  const share = value / 255;
  return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
});

/**
 * How far the light points of an area stand out from its dark ones, from 1 to 21, by the mean
 * luminance of each: or null when all its points are light or all are dark, so that it shows
 * nothing.
 */
export function contrast(picture: Picture, area: Rectangle): number | null {
  if (!liesIn(picture, area)) throw new PictureError('rectangle');
  const { width, channels, points } = picture.bits === 1 ? expanded(picture) : picture;
  const light = { sum: 0, count: 0 };
  const ink = { sum: 0, count: 0 };
  for (let row = area.top; row < area.top + area.height; row += 1) {
    const from = row * width + area.left;
    for (let point = from; point < from + area.width; point += 1) {
      const at = point * channels;
      const red = points[at] ?? 0;
      const [green, blue] =
        channels === 1 ? [red, red] : [points[at + 1] ?? 0, points[at + 2] ?? 0];
      const side = red + green + blue < 3 * dark ? ink : light;
      side.count += 1;
      side.sum +=
        0.2126 * (luminances[red] ?? 0) +
        0.7152 * (luminances[green] ?? 0) +
        0.0722 * (luminances[blue] ?? 0);
    }
  }
  if (light.count === 0 || ink.count === 0) return null;
  return (light.sum / light.count + 0.05) / (ink.sum / ink.count + 0.05);
}

/** The smallest form that holds every point of the picture as it is. */
export function reduced(picture: Picture): Picture {
  const grey = asGrey(picture);
  if (grey === null) return picture;
  return asOneBit(grey) ?? grey;
}

function asGrey(picture: Picture): Picture | null {
  if (picture.channels === 1) return picture;
  const { width, height, points } = picture;
  const greys = new Uint8Array(width * height);
  for (let at = 0, from = 0; at < greys.length; at += 1, from += 3) {
    const value = points[from] ?? 0;
    if (points[from + 1] !== value || points[from + 2] !== value) return null;
    greys[at] = value;
  }
  return { width, height, channels: 1, bits: 8, points: greys };
}

function asOneBit(grey: Picture): Picture | null {
  if (grey.bits === 1) return grey;
  if (!grey.points.every((value) => value === 0 || value === white)) return null;
  const { width, height, points } = grey;
  const small: Picture = { width, height, channels: 1, bits: 1, points: new Uint8Array(0) };
  const rowBytes = bytesOfRow(small);
  small.points = new Uint8Array(height * rowBytes);
  for (let row = 0; row < height; row += 1) {
    for (let at = 0; at < width; at += 1) {
      if (points[row * width + at] === white) setWhite(small.points, row * rowBytes, at);
    }
  }
  return small;
}

function setWhite(points: Uint8Array, row: number, at: number): void {
  const byte = row + (at >> 3);
  points[byte] = (points[byte] ?? 0) | (0x80 >> (at & 7));
}

/** The picture with three bytes a point again. */
export function expanded(picture: Picture): Picture {
  const { width, height, channels, bits, points } = picture;
  if (channels === 3) return picture;
  const rowBytes = bytesOfRow(picture);
  const all = new Uint8Array(width * height * 3);
  for (let at = 0; at < width * height; at += 1) {
    const [row, column] = [Math.floor(at / width), at % width];
    const bit = 0x80 >> (column & 7);
    const isWhite = ((points[row * rowBytes + (column >> 3)] ?? 0) & bit) !== 0;
    const value = bits === 8 ? (points[at] ?? 0) : isWhite ? white : 0;
    all.fill(value, at * 3, at * 3 + 3);
  }
  return { width, height, channels: 3, bits: 8, points: all };
}

const bytesOfRow = ({ width, channels, bits }: Picture): number =>
  Math.ceil((width * channels * bits) / 8);

/** The picture as a PNG: no point is lost, and nothing is in it but the size and the points. */
export function png(picture: Picture): Uint8Array {
  const { width, height, channels, bits, points } = picture;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(bits, 8);
  header.writeUInt8(channels === 3 ? 2 : 0, 9);
  // Before each row stands the number of its filter: 0, which is none.
  const rowBytes = bytesOfRow(picture);
  const rows = new Uint8Array(height * (rowBytes + 1));
  for (let row = 0; row < height; row += 1) {
    rows.set(points.subarray(row * rowBytes, (row + 1) * rowBytes), row * (rowBytes + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Uint8Array): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, sum]);
}

/** The hash of a picture: of its size and its form, big-endian, and of its points as they are. */
export function rawPictureHash({ width, height, channels, bits, points }: Picture): Uint8Array {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(channels, 8);
  header.writeUInt8(bits, 9);
  return createHash('sha256').update(header).update(points).digest();
}

/** The hash of a picture as it is kept and served: of the bytes of its PNG. */
export const imageHash = (encoded: Uint8Array): Uint8Array =>
  createHash('sha256').update(encoded).digest();
