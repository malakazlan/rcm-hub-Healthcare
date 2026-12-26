import type { ColumnType } from './columns.ts';

/** Microseconds since 1970-01-01T00:00:00Z, or an ISO text with a zone and at most six decimals. */
export type Instant = { readonly microseconds: bigint } | string;
export type DetailItem = null | boolean | number | string;
export type DetailValue = DetailItem | readonly DetailItem[];
/** The further values of an event, by their names. */
export type Detail = Readonly<Record<string, DetailValue>>;

/** What stands for a value of each type of column. */
export interface ValueOf {
  uuid: string;
  text: string;
  'text[]': readonly string[];
  integer: number;
  'timestamp with time zone': Instant;
  bytea: Uint8Array;
  inet: string;
  jsonb: Detail;
}

/** Refuses a value. It names the place and never the value. */
export function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
}

/** The names of an object's own fields, or `null` when one is hidden or is no text. */
export function ownNames(object: object): string[] | null {
  const names = Object.keys(object);
  return Reflect.ownKeys(object).length === names.length ? names : null;
}

/** A number of 4 bytes, big-endian. The caller has made sure that it fits. */
export function int32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, value);
  return bytes;
}

/** A number of 8 bytes, big-endian. The caller has made sure that it fits. */
export function int64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value);
  return bytes;
}

export const fitsIn64Bits = (value: bigint): boolean => BigInt.asIntN(64, value) === value;

export const withLength = (bytes: Uint8Array): Uint8Array =>
  Buffer.concat([int32(bytes.length), bytes]);

export function uuidBytes(value: unknown, place: string): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return refuse(place, 'not a uuid');
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

export const uuidText = (bytes: Uint8Array): string =>
  Buffer.from(bytes)
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

function textBytes(value: unknown, place: string): Uint8Array {
  // Half a character has no bytes in UTF-8: it would be written as another one.
  if (typeof value !== 'string' || !value.isWellFormed()) return refuse(place, 'not a text');
  return Buffer.from(value, 'utf8');
}

function textsBytes(value: unknown, place: string): Uint8Array {
  if (!Array.isArray(value)) return refuse(place, 'not a list');
  const texts = Array.from(value, (one: unknown) => withLength(textBytes(one, place)));
  return Buffer.concat([int32(texts.length), ...texts]);
}

export function integerBytes(value: unknown, place: string): Uint8Array {
  // A number that is not whole, or does not fit in 32 bits, changes when it is cut to them.
  if (typeof value !== 'number' || (value | 0) !== value) {
    return refuse(place, 'not an integer of 32 bits');
  }
  return int32(value);
}

function bytesOf(value: unknown, place: string): Uint8Array {
  return value instanceof Uint8Array ? value : refuse(place, 'not bytes');
}

const instantText =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/;

function instantBytes(value: unknown, place: string): Uint8Array {
  const microseconds = typeof value === 'string' ? microsecondsOf(value) : microsecondsIn(value);
  if (microseconds === null || !fitsIn64Bits(microseconds)) return refuse(place, 'not an instant');
  return int64(microseconds);
}

function microsecondsIn(value: unknown): bigint | null {
  if (typeof value !== 'object' || value === null || !('microseconds' in value)) return null;
  if (ownNames(value)?.join() !== 'microseconds') return null;
  return typeof value.microseconds === 'bigint' ? value.microseconds : null;
}

function microsecondsOf(text: string): bigint | null {
  const [, clock, decimals = '', sign, hours, minutes] = instantText.exec(text) ?? [];
  if (clock === undefined) return null;
  const milliseconds = Date.parse(`${clock}Z`);
  // A day that is not in the calendar is refused or read as a later one.
  if (Number.isNaN(milliseconds)) return null;
  if (!new Date(milliseconds).toISOString().startsWith(clock)) return null;
  const ahead = (sign === '-' ? -1 : 1) * (Number(hours ?? 0) * 60 + Number(minutes ?? 0));
  return (
    BigInt(milliseconds) * 1000n + BigInt(decimals.padEnd(6, '0')) - BigInt(ahead) * 60_000_000n
  );
}

function addressBytes(value: unknown, place: string): Uint8Array {
  const [, address, length] =
    typeof value === 'string' ? (/^([^/]+)(?:\/(0|[1-9]\d{0,2}))?$/.exec(value) ?? []) : [];
  const parts = address === undefined ? null : (ipv4(address) ?? ipv6(address));
  if (parts === null) return refuse(place, 'not an address');
  const bits = parts.length * 8;
  const prefix = length === undefined ? bits : Number(length);
  if (prefix > bits) return refuse(place, 'not an address');
  return Uint8Array.of(parts.length === 4 ? 4 : 6, prefix, ...parts);
}

/** The 4 bytes, or `null` when it is no such address. A leading nought is read in two ways: refused. */
function ipv4(text: string): number[] | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(text)) return null;
  const bytes = text.split('.').map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : null;
}

/** The 16 bytes, or `null` when it is no such address. A zone, as in `%eth0`, is part of none. */
function ipv6(text: string): number[] | null {
  const halves = text.split('::').map(ipv6Groups);
  const [head, tail] = halves;
  if (!head || tail === null || halves.length > 2) return null;
  if (tail === undefined) return head.length === 16 ? head : null;
  const missing = 16 - head.length - tail.length;
  // The two colons stand for one group at least, and an IPv4 address only at the end.
  if (missing < 2 || text.split('::')[0]?.includes('.')) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

function ipv6Groups(text: string): number[] | null {
  if (text === '') return [];
  const groups = text.split(':');
  const bytes = groups.map((group, index) => {
    if (index === groups.length - 1 && group.includes('.')) return ipv4(group);
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 255];
  });
  return bytes.includes(null) ? null : bytes.flatMap((one) => one ?? []);
}

const kinds = { nothing: 0, no: 1, yes: 2, number: 3, text: 4, list: 5 };

function detailBytes(value: unknown, place: string): Uint8Array {
  if (!isPlainObject(value)) return refuse(place, 'not an object of further values');
  if (ownNames(value) === null) return refuse(place, 'a name that is hidden or no text');
  const named = Object.entries(value)
    .map(([name, content]) => ({ name: textBytes(name, place), content }))
    .sort((a, b) => Buffer.compare(a.name, b.name));
  return Buffer.concat([
    int32(named.length),
    ...named.flatMap(({ name, content }) => [
      withLength(name),
      Array.isArray(content) ? listBytes(content, place) : itemBytes(content, place),
    ]),
  ]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function listBytes(list: unknown[], place: string): Uint8Array {
  const items = Array.from(list, (item) => itemBytes(item, place));
  return Buffer.concat([Uint8Array.of(kinds.list), int32(items.length), ...items]);
}

function itemBytes(value: unknown, place: string): Uint8Array {
  if (value === null) return Uint8Array.of(kinds.nothing);
  if (typeof value === 'boolean') return Uint8Array.of(value ? kinds.yes : kinds.no);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return refuse(place, 'not a whole number');
    return Buffer.concat([Uint8Array.of(kinds.number), int64(BigInt(value))]);
  }
  if (typeof value === 'string') {
    return Buffer.concat([Uint8Array.of(kinds.text), withLength(textBytes(value, place))]);
  }
  return refuse(place, 'not a further value');
}

/** The bytes of a value that is there, for each type of column. */
export const encoders: Readonly<Record<ColumnType, (value: unknown, place: string) => Uint8Array>> =
  {
    uuid: uuidBytes,
    text: textBytes,
    'text[]': textsBytes,
    integer: integerBytes,
    'timestamp with time zone': instantBytes,
    bytea: bytesOf,
    inet: addressBytes,
    jsonb: detailBytes,
  };
