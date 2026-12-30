/**
 * Whether a signature of ES256 is written in the one way of DER: a sequence (30) of two
 * numbers (02), none negative and none longer than it must be. The library reads others too,
 * and reads long ones slowly.
 */
export function isStrictDer(bytes: Uint8Array): boolean {
  /** Where the number that begins at `at` ends. */
  const end = (at: number): number => {
    const [kind, length = 0, first = 0x80, second = 0] = bytes.subarray(at, at + 4);
    const isShortest = first !== 0 || length === 1 || second >= 0x80;
    const isNumber = kind === 0x02 && length > 0 && first < 0x80;
    // 32 bytes are the size of the curve; a 33rd is the zero before a high first bit.
    const fits = length <= 32 || (length === 33 && first === 0);
    return isNumber && isShortest && fits ? at + 2 + length : NaN;
  };
  return bytes[0] === 0x30 && bytes[1] === bytes.length - 2 && end(end(2)) === bytes.length;
}
