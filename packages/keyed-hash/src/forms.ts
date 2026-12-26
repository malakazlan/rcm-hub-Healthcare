import { isBytes, refuse } from './plain.ts';

/** The normal form of one field. It is never edited: another form gets a name of its own. */
export type Form = 'text' | 'uuid' | 'bytes' | 'whole_number';

function textBytes(value: unknown, place: string): Uint8Array {
  // Half a character has no bytes in UTF-8: it would be written as another one.
  if (typeof value !== 'string' || !value.isWellFormed()) return refuse(place, 'not a text');
  return Buffer.from(value, 'utf8');
}

function uuidBytes(value: unknown, place: string): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return refuse(place, 'not a uuid');
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

const bytesOf = (value: unknown, place: string): Uint8Array =>
  isBytes(value) ? value : refuse(place, 'not bytes');

function wholeNumberBytes(value: unknown, place: string): Uint8Array {
  const whole = Number.isSafeInteger(value) ? BigInt(value as number) : value;
  if (typeof whole !== 'bigint' || BigInt.asIntN(64, whole) !== whole) {
    return refuse(place, 'not a whole number of 64 bits');
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, whole);
  return bytes;
}

/** The bytes of a value in each form. A value of another form throws. */
export const forms: Readonly<Record<Form, (value: unknown, place: string) => Uint8Array>> = {
  text: textBytes,
  uuid: uuidBytes,
  bytes: bytesOf,
  whole_number: wholeNumberBytes,
};
