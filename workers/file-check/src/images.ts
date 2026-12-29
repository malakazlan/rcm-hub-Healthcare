import { limits } from '@rcm/file-child-contract';
import { crc32 } from 'node:zlib';
import { intact, Refusal } from './refusal.ts';

interface Size {
  width: number;
  height: number;
}

function drawable({ width, height }: Size): Size {
  intact(width >= 1 && height >= 1);
  if (width * height > limits.megapixels * 1_000_000) throw new Refusal('over_megapixels');
  return { width, height };
}

/** The size its header states, when its chunks lead to its end. */
export function checkPng(bytes: Buffer): Size {
  let size: Size | null = null;
  let hasData = false;
  let at = 8;
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const next = at + 12 + length;
    intact(next <= bytes.length);
    if (size === null) {
      intact(type === 'IHDR' && length === 13);
      intact(crc32(bytes.subarray(at + 4, at + 21)) === bytes.readUInt32BE(at + 21));
      size = drawable({ width: bytes.readUInt32BE(at + 8), height: bytes.readUInt32BE(at + 12) });
    }
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') {
      intact(hasData);
      return size;
    }
    at = next;
  }
  throw new Refusal('broken');
}

/** Markers of the frame: C0 to CF without the tables (C4, CC) and the reserved one (C8). */
const isFrame = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/** The size its first frame states, when a scan and the end follow it. */
export function checkJpeg(bytes: Buffer): Size {
  let size: Size | null = null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    intact(bytes[at] === 0xff);
    const marker = bytes[at + 1] ?? 0;
    // A marker may have more of its first byte in front of it.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    const next = at + 2 + length;
    intact(length >= 2 && next <= bytes.length);
    if (size === null && isFrame(marker)) {
      intact(length >= 8);
      size = drawable({ width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) });
    }
    if (marker === 0xda) {
      intact(size !== null && bytes.indexOf(Buffer.from([0xff, 0xd9]), next) !== -1);
      return size;
    }
    at = next;
  }
  throw new Refusal('broken');
}

const imageWidth = 256;
const imageLength = 257;

/** The pages of its chain of directories, and the size of the image when it is one. */
export function checkTiff(bytes: Buffer): { pages: number } & Partial<Size> {
  const isLittle = bytes[0] === 0x49;
  const short = (at: number): number => {
    intact(at + 2 <= bytes.length);
    return isLittle ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  };
  const long = (at: number): number => {
    intact(at + 4 <= bytes.length);
    return isLittle ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  };

  const seen = new Set<number>();
  let first: Size | null = null;
  let at = long(4);
  while (at !== 0) {
    intact(!seen.has(at));
    if (seen.size === limits.pages) throw new Refusal('over_pages');
    seen.add(at);
    const fields = short(at);
    const next = at + 2 + fields * 12;
    intact(next + 4 <= bytes.length);
    const valueOf = (tag: number): number => {
      for (let field = at + 2; field < next; field += 12) {
        if (short(field) !== tag) continue;
        const type = short(field + 2);
        intact((type === 3 || type === 4) && long(field + 4) === 1);
        return type === 3 ? short(field + 8) : long(field + 8);
      }
      throw new Refusal('broken');
    };
    const size = drawable({ width: valueOf(imageWidth), height: valueOf(imageLength) });
    first ??= size;
    at = long(next);
  }
  intact(first !== null);
  return seen.size === 1 ? { pages: 1, ...first } : { pages: seen.size };
}
