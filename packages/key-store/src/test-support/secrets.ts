/** Every form in which the bytes of a key could stand in a text. */
export function formsOf(key: Uint8Array): string[] {
  const bytes = Buffer.from(key);
  const hex = bytes.toString('hex');
  return [
    hex,
    hex.toUpperCase(),
    // Base64 of the key alone; without its last sign, which depends on what follows it.
    bytes.toString('base64').slice(0, 42),
    bytes.toString('base64url').slice(0, 42),
    // As the runtime prints bytes, and as a list of numbers.
    (hex.match(/../g) ?? []).slice(0, 16).join(' '),
    [...bytes].slice(0, 8).join(','),
    [...bytes].slice(0, 8).join(', '),
  ];
}
