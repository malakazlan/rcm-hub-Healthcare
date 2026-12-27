import { createSecretKey, type KeyObject } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs';

/** The root of each version that is held. */
export type RootKeys = (version: number) => KeyObject | undefined;

/** What wraps the first keys of the store. Nothing but its maker knows where it comes from. */
export interface Root {
  keys: RootKeys;
  /** The version that new keys are wrapped by. */
  newest: number;
}

const longest = 65_536;
const lineFeed = 0x0a;
const comment = 0x23;
const hexLength = 64;

/** Says which file and what is wrong with it, and nothing that stands in it. */
class RootFileError extends Error {
  override readonly name = 'RootFileError';

  constructor(path: string, problem: string) {
    super(`the root file ${path}: ${problem}`);
  }
}

/** What is wrong with the file itself, or null when only its owner reads and writes it. */
function problemOf(file: Stats): string | null {
  if (!file.isFile()) return 'it is not a regular file';
  if (file.uid !== process.geteuid?.()) return 'it belongs to another user';
  if ((file.mode & 0o7777 & ~0o600) !== 0) {
    return 'its mode gives more than its owner may have (0600)';
  }
  return null;
}

/**
 * The bytes of the file that was seen under this path, noughts after them. Whatever was put
 * in its place since is not read: a link is not followed, and nothing is waited for.
 */
export function bytesOf(path: string, seen: Stats): Uint8Array {
  const swapped = (): Error => new RootFileError(path, 'it changed while it was opened');
  let file;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw swapped();
  }
  try {
    const opened = fstatSync(file);
    if (opened.dev !== seen.dev || opened.ino !== seen.ino || problemOf(opened) !== null) {
      throw swapped();
    }
    const bytes = new Uint8Array(longest + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) {
      read = readSync(file, bytes, length, bytes.length - length, null);
    }
    if (length <= longest) return bytes.subarray(0, length);
    bytes.fill(0);
    throw new RootFileError(path, 'it is longer than 64 KiB');
  } finally {
    closeSync(file);
  }
}

/** The number a hexadecimal character stands for, or one below 0 for any other. */
function digitOf(character: number): number {
  if (character <= 0x39) return character - 0x30;
  const small = character | 0x20;
  return small >= 0x61 && small <= 0x66 ? small - 0x57 : -1;
}

/**
 * The roots that these bytes state, one on a line. No text is made of them, because a text
 * cannot be overwritten: they are read where they stand, and they are noughts afterwards.
 */
export function rootsIn(path: string, bytes: Uint8Array): Root {
  const roots = new Map<number, KeyObject>();
  const refuse = (problem: string): never => {
    throw new RootFileError(path, problem);
  };
  const read = (line: Uint8Array, number: number): void => {
    const at = `line ${String(number)}`;
    const other = `${at} is not a version from 1 to 65535 and 64 hexadecimal characters`;
    const digits = line.subarray(0, -hexLength - 1);
    const hex = line.subarray(digits.length + 1);
    // The version alone is made a text of: it is no part of a key.
    const version = Buffer.from(digits).toString('latin1');
    if (line[digits.length] !== 0x20 || !/^[1-9][0-9]{0,4}$/.test(version)) return refuse(other);
    if (Number(version) > 65_535) return refuse(other);
    let found = 0;
    for (let place = 0; place < hexLength; place += 2) {
      const [high, low] = [digitOf(hex[place] ?? 0), digitOf(hex[place + 1] ?? 0)];
      if (high < 0 || low < 0) return refuse(other);
      hex[place / 2] = high * 16 + low;
      found |= high | low;
    }
    if (found === 0) return refuse(`${at} is a key of nothing but noughts`);
    if (roots.has(Number(version))) return refuse(`${at} names a version a second time`);
    roots.set(Number(version), createSecretKey(hex.subarray(0, hexLength / 2)));
  };

  try {
    let start = 0;
    for (let number = 1; start < bytes.length; number += 1) {
      const next = bytes.indexOf(lineFeed, start);
      const end = next === -1 ? bytes.length : next;
      const line = bytes.subarray(start, end);
      const isBlank = line.every((byte) => byte === 0x20);
      if (!isBlank && line[0] !== comment) read(line, number);
      start = end + 1;
    }
    if (roots.size === 0) refuse('it holds no root');
  } finally {
    bytes.fill(0);
  }
  return { keys: (version) => roots.get(version), newest: Math.max(...roots.keys()) };
}

/**
 * The roots from a file that only the user of this process can read: on each line a version
 * and 64 hexadecimal characters. A line that is blank or starts with `#` is passed over.
 */
export function rootFromFile(path: string): Root {
  let seen;
  try {
    seen = lstatSync(path);
  } catch {
    throw new RootFileError(path, 'it is not there');
  }
  const problem = problemOf(seen);
  if (problem !== null) throw new RootFileError(path, problem);
  return rootsIn(path, bytesOf(path, seen));
}
