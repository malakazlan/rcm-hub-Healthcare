import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Binding } from '../index.ts';

interface Vector {
  name: string;
  binding: Binding;
  clearLength: number;
  header: string;
  segments: { nonce: string; additionalData: string; tag: string }[];
  sealedLength: number;
  sealedSha256: string;
  sealed?: string;
}

export const { vectors } = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../vectors.json'), 'utf8'),
) as { vectors: Vector[] };

const numbers = (length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => index + 1);
/** The key of the vectors, a new array each time, and their nonce prefix. */
export const vectorKey = (): Uint8Array => numbers(32);
export const vectorPrefix = numbers(7);

/** Clear bytes as the vectors have them. */
export function clearBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length; at += 1) bytes[at] = at % 251;
  return bytes;
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** The bytes as a source, in chunks of this size. */
export async function* sourceOf(
  bytes: Uint8Array,
  size = bytes.length || 1,
): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) {
    yield await Promise.resolve(bytes.subarray(at, at + size));
  }
}

export async function gathered(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part);
  return new Uint8Array(Buffer.concat(parts));
}
