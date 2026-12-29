import assert from 'node:assert/strict';
import { crc32, inflateSync } from 'node:zlib';

export interface ReadPng {
  width: number;
  height: number;
  bits: number;
  colourType: number;
  /** The rows without the byte of their filter, one after the other. */
  rows: Buffer;
}

/** Reads a PNG of three chunks and rows without a filter: all that the product writes. */
export function readPng(png: Uint8Array): ReadPng {
  const bytes = Buffer.from(png);
  assert.equal(bytes.toString('latin1', 0, 8), '\x89PNG\r\n\x1a\n');
  const chunks: [type: string, data: Buffer][] = [];
  let at = 8;
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const named = bytes.subarray(at + 4, at + 8 + length);
    assert.equal(bytes.readUInt32BE(at + 8 + length), crc32(named));
    chunks.push([named.toString('latin1', 0, 4), named.subarray(4)]);
    at += 12 + length;
  }
  assert.deepEqual(
    chunks.map(([type]) => type),
    ['IHDR', 'IDAT', 'IEND'],
  );
  const [header = Buffer.of(), data = Buffer.of(), end = Buffer.of()] = chunks.map(([, d]) => d);
  assert.deepEqual([header.length, end.length], [13, 0]);
  // The method of the compression, the kind of the filters, and no interlacing.
  assert.deepEqual([...header.subarray(10)], [0, 0, 0]);
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [bits = 0, colourType = 0] = header.subarray(8);
  const rowBytes = Math.ceil((width * bits * (colourType === 2 ? 3 : 1)) / 8);
  const filtered = inflateSync(data);
  assert.equal(filtered.length, height * (rowBytes + 1));
  const rows = Array.from({ length: height }, (_, row) => {
    const start = row * (rowBytes + 1);
    assert.equal(filtered[start], 0);
    return filtered.subarray(start + 1, start + 1 + rowBytes);
  });
  return { width, height, bits, colourType, rows: Buffer.concat(rows) };
}
