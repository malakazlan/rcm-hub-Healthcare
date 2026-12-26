import { copyOf, fieldsOf, joined, refuse } from './plain.ts';

/** Where a stored value belongs. It can be read there and nowhere else. */
export interface Place {
  firm: string;
  table: string;
  column: string;
  /** The uuid of the row, or the 1 to 200 bytes of its key when that is not one uuid. */
  row: string | Uint8Array;
  /** What a caller binds besides, up to 200 bytes. It is left out for an ordinary field. */
  extra?: Uint8Array;
}

const parts: readonly (string | symbol)[] = ['firm', 'table', 'column', 'row', 'extra'];
const longestPart = 200;

function uuidBytes(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

const nameBytes = (value: unknown): Uint8Array | null =>
  typeof value === 'string' && value.isWellFormed() ? Buffer.from(value, 'utf8') : null;

/** Bytes with their length before them, so that no byte can pass from one part to the next. */
function counted(bytes: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return joined(length, bytes);
}

/** The bytes of a place, all of which are bound into the value that is stored there. */
export function placeBytes(place: Place): Uint8Array {
  const given = fieldsOf(place, 'place');
  // Its name is not said: it can be a value that was put in the wrong place.
  if (![...given.keys()].every((name) => parts.includes(name))) {
    refuse('place', 'something that is no part of one');
  }
  const short = (part: string, bytes: Uint8Array | null, rule: string): Uint8Array =>
    bytes === null || bytes.length === 0 || bytes.length > longestPart
      ? refuse(`place ${part}`, rule)
      : counted(bytes);
  const nameRule = 'not a name of 1 to 200 bytes';
  const row = given.get('row');
  const extra = given.has('extra') ? copyOf(given.get('extra')) : new Uint8Array();
  if (extra === null || extra.length > longestPart) {
    return refuse('place extra', 'not 0 to 200 bytes');
  }

  return joined(
    uuidBytes(given.get('firm')) ?? refuse('place firm', 'not a uuid'),
    short('table', nameBytes(given.get('table')), nameRule),
    short('column', nameBytes(given.get('column')), nameRule),
    short('row', uuidBytes(row) ?? copyOf(row), 'not a uuid, nor a key of 1 to 200 bytes'),
    counted(extra),
  );
}
