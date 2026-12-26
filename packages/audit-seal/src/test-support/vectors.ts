import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Batch, Scope } from '../batch.ts';
import { eventColumns } from '../columns.ts';
import type { AuditEvent, EventRecord } from '../event.ts';

interface VectorFile {
  events: {
    name: string;
    event: Record<string, unknown>;
    records: EventRecord[];
    bytes: string;
    hash: string;
  }[];
  batches: {
    name: string;
    batch: {
      scope: Scope;
      first: string;
      last: string;
      count: number;
      hashes: string[];
      previousSeal: string | null;
    };
    keyVersion: number;
    bytes: string;
    digest: string;
    seal: string;
    header: string;
  }[];
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../vectors.json'), 'utf8'),
) as VectorFile;

/** Hexadecimal text and 64-bit numbers, which JSON has no form for, as the values they stand for. */
function eventOf(written: Record<string, unknown>): AuditEvent {
  const event = { ...written };
  for (const { name, type } of eventColumns) {
    const value = event[name];
    if (type === 'bytea' && typeof value === 'string') event[name] = unhex(value);
  }
  const instant = event.occurred_at;
  if (typeof instant === 'object' && instant !== null && 'microseconds' in instant) {
    event.occurred_at = { microseconds: BigInt(String(instant.microseconds)) };
  }
  return event as unknown as AuditEvent;
}

export const eventVectors = file.events.map((vector) => ({
  ...vector,
  event: eventOf(vector.event),
}));

export const batchVectors = file.batches.map((vector) => ({
  ...vector,
  batch: {
    ...vector.batch,
    first: BigInt(vector.batch.first),
    last: BigInt(vector.batch.last),
    hashes: vector.batch.hashes.map(unhex),
    previousSeal: vector.batch.previousSeal === null ? null : unhex(vector.batch.previousSeal),
  } satisfies Batch,
}));

/** The first vector of a list that has to have one. */
export function firstOf<T>(list: readonly T[]): T {
  const [first] = list;
  if (first === undefined) throw new Error('the vector file is empty');
  return first;
}
