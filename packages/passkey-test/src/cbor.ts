export type Cbor = number | string | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

/** Writes the part of CBOR (RFC 8949) that an authenticator uses. */
export function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string')
    return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([key, held]) => [cbor(key), cbor(held)]),
  ]);
}

/** The first byte holds the kind and a small number; a larger number follows it. */
function head(kind: number, count: number): Buffer {
  if (count < 24) return Buffer.of((kind << 5) | count);
  if (count < 0x100) return Buffer.of((kind << 5) | 24, count);
  const long = Buffer.of((kind << 5) | 25, 0, 0);
  long.writeUInt16BE(count, 1);
  return long;
}
