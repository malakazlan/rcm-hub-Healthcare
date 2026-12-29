import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jpeg, pdf, png, tiff, xlsx, zip } from '../test-support/build.ts';
import { checked } from '../test-support/run.ts';

test('check: a damaged file gets an answer of the contract and ends no child [SR-P4-007]', async () => {
  const entries = [
    { name: 'a.csv', data: 'a,b\nc,d\n', deflate: true },
    { name: 'b.png', data: png(2, 2), descriptor: true },
  ];
  const files = {
    pdf: pdf(2),
    stream: pdf(1, { crossReferenceStream: true }),
    png: png(3, 3),
    jpeg: jpeg(3, 3, { before: [[0xe1, Buffer.alloc(9)]] }),
    tiff: tiff([
      [1, 1],
      [2, 2],
    ]),
    csv: Buffer.from('"a",b\r\nc,"d""e"\r\n'),
    zip: zip(entries),
    large: zip(entries, { zip64: true, comment: 'c' }),
    xlsx: xlsx(),
  };
  for (const [name, whole] of Object.entries(files)) {
    // `checked` reads the answer against the contract, and throws when the check does.
    const step = Math.max(1, Math.floor(whole.length / 30));
    for (let at = 0; at < whole.length; at += step) {
      for (const value of [0x00, 0xff, (whole[at] ?? 0) ^ 0x01]) {
        const damaged = Buffer.from(whole);
        damaged[at] = value;
        await assert.doesNotReject(checked(damaged), `${name}: ${String(value)} at ${String(at)}`);
      }
      if (at > 0)
        await assert.doesNotReject(checked(whole.subarray(0, at)), `${name}: ${String(at)}`);
    }
  }
});
