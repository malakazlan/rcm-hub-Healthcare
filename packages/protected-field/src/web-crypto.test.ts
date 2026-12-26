// A second computation of the format, with the platform's other cryptography interface. It
// is written from the format and shares nothing with the package, so that a mistake in the
// one is not in the other.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

interface Vector {
  name: string;
  keyVersion: number;
  place: {
    firm: string;
    table: string;
    column: string;
    row: { uuid?: string; bytes?: string };
    extra?: string;
  };
  text: string;
  salt: string;
  info: string;
  nonce: string;
  additionalData: string;
  stored: string;
}

const { subtle } = globalThis.crypto;
const { vectors } = JSON.parse(
  readFileSync(join(import.meta.dirname, '../vectors.json'), 'utf8'),
) as { vectors: Vector[] };

const uuidHex = (uuid: string): string => uuid.split('-').join('');
const textHex = (text: string): string => Buffer.from(text, 'utf8').toString('hex');
const counted = (part: string): string => (part.length / 2).toString(16).padStart(8, '0') + part;

test('protected field: each vector opens with a second computation [ADR-021]', async () => {
  assert.equal(vectors.length, 7);
  for (const { name, keyVersion, place, text, salt, info, nonce, ...vector } of vectors) {
    const version = keyVersion.toString(16).padStart(2, '0');
    const row = place.row.uuid === undefined ? place.row.bytes : uuidHex(place.row.uuid);
    const additionalData = [
      '01',
      version,
      uuidHex(place.firm),
      counted(textHex(place.table)),
      counted(textHex(place.column)),
      counted(row ?? assert.fail(name)),
      counted(place.extra ?? ''),
    ].join('');
    assert.equal(additionalData, vector.additionalData, name);
    const before = `01${version}${salt}${nonce}`;
    assert.equal(vector.stored.slice(0, 60), before, name);
    assert.equal(info, 'rcm.protected-field.1', name);

    // Version 1 of the data key is the numbers 1 to 32, version 2 the numbers 33 to 64.
    const numbers = Array.from({ length: 32 }, (_, index) => 32 * (keyVersion - 1) + index + 1);
    const dataKey = await subtle.importKey('raw', Uint8Array.from(numbers), 'HKDF', false, [
      'deriveKey',
    ]);
    const subKey = await subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: Buffer.from(salt, 'hex'),
        info: Buffer.from(info, 'utf8'),
      },
      dataKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
    const opened = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: Buffer.from(nonce, 'hex'),
        additionalData: Buffer.from(additionalData, 'hex'),
        tagLength: 128,
      },
      subKey,
      Buffer.from(vector.stored.slice(60), 'hex'),
    );
    assert.equal(Buffer.from(opened).toString('utf8'), text, name);
  }
});
