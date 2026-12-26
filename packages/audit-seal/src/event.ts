import { createHash } from 'node:crypto';
import { eventColumns, recordColumns, type Column } from './columns.ts';
import {
  encoders,
  int32,
  ownNames,
  refuse,
  uuidBytes,
  withLength,
  type ValueOf,
} from './values.ts';

/** A value for every column of the list, under its name: `null` where it is empty. */
type RowOf<Columns extends readonly Column[]> = {
  readonly [C in Columns[number] as C['name']]:
    ValueOf[C['type']] | (C['required'] extends true ? never : null);
};

/** A row of `audit.event`. */
export type AuditEvent = RowOf<typeof eventColumns>;
/** A row of `audit.event_record`, without the key of its event. */
export type EventRecord = RowOf<typeof recordColumns>;

/** Version 1 of the encoding. Every change to what follows is another version. */
const version = 1;

/**
 * The bytes that the hash of an event covers: every column, the count of its records and
 * every record in the order of its position. No two events share them.
 */
export function eventBytes(event: AuditEvent, records: readonly EventRecord[]): Uint8Array {
  // Asked of another name: the question would make every record `any`.
  const list: unknown = records;
  if (!Array.isArray(list)) refuse('records', 'not a list');
  if (event.part_count !== records.length) refuse('part_count', 'not the number of records');
  const firm = uuidBytes(event.firm_id, 'firm_id');
  return Buffer.concat([
    Uint8Array.of(version),
    ...rowBytes(eventColumns, event),
    int32(records.length),
    // Spread first: `flatMap` passes over a hole, and a record would be missing in silence.
    ...[...records].flatMap((record, index) => {
      const place = `record ${String(index + 1)}`;
      if (record.position !== index + 1) refuse(place, 'not in the order of its position');
      if (Buffer.compare(uuidBytes(record.firm_id, `${place} firm_id`), firm) !== 0) {
        refuse(place, 'of another firm');
      }
      return rowBytes(recordColumns, record, `${place} `);
    }),
  ]);
}

/** SHA-256 over the bytes of the event. */
export const eventHash = (event: AuditEvent, records: readonly EventRecord[]): Uint8Array =>
  createHash('sha256').update(eventBytes(event, records)).digest();

function rowBytes(
  columns: readonly Column[],
  row: Readonly<Record<string, unknown>>,
  place = '',
): Uint8Array[] {
  const isColumn = (field: string): boolean => columns.some(({ name }) => name === field);
  if (!ownNames(row)?.every(isColumn)) {
    refuse(`${place}row`, 'a field that is no column');
  }
  return columns.flatMap(({ name, type, required }) => {
    const value = Object.hasOwn(row, name) ? row[name] : undefined;
    if (value === undefined) refuse(`${place}${name}`, 'missing');
    if (value !== null) return [Uint8Array.of(1), withLength(encoders[type](value, place + name))];
    return required ? refuse(`${place}${name}`, 'empty') : [Uint8Array.of(0)];
  });
}
