import { randomBytes, randomFillSync } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

/** Where the root stands in the containers that see it, and the number of the key service. */
export const place = { folder: '/run/rcm/root', owner: 1105 };
const name = 'root.key';

/** For the tests. No setting and no word reaches any of it. */
export interface RootOptions {
  folder?: string;
  owner?: number;
  random?: (bytes: Uint8Array) => void;
  write?: (file: number, bytes: Uint8Array) => number;
  sync?: (file: number) => void;
  own?: (file: number, owner: number) => void;
}

const digits = Buffer.from('0123456789abcdef');
const length = 32;
/** Outside the heap of the runtime, which moves small arrays and leaves their bytes behind. */
const roomFor = (size: number): Uint8Array => new Uint8Array(new ArrayBuffer(size));

/** Version 1 of the root, as `rootFromFile` reads it. No text is made: it could not be overwritten. */
function lineOf(key: Uint8Array): Uint8Array {
  const start = Buffer.from('1 ');
  const line = roomFor(start.length + 2 * length + 1);
  line.set(start);
  key.forEach((byte, index) => {
    line[start.length + 2 * index] = digits[byte >> 4] ?? 0;
    line[start.length + 2 * index + 1] = digits[byte & 15] ?? 0;
  });
  line[line.length - 1] = 0x0a;
  return line;
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function syncFolder(folder: string): void {
  const listed = openSync(folder, constants.O_RDONLY);
  try {
    fsyncSync(listed);
  } finally {
    closeSync(listed);
  }
}

/** Writes a root of its own making, or gives false when there is one. It throws for a failure. */
function write({ folder, owner, random, write, sync, own }: Required<RootOptions>): boolean {
  const path = join(folder, name);
  if (isThere(path)) return false;
  const beside = join(folder, `.${name}.${randomBytes(8).toString('hex')}`);
  const key = roomFor(length);
  let line = roomFor(0);
  let isNamed = false;
  const { O_CREAT, O_EXCL, O_WRONLY } = constants;
  const file = openSync(beside, O_CREAT | O_EXCL | O_WRONLY, 0o400);
  try {
    random(key);
    line = lineOf(key);
    if (write(file, line) !== line.length) throw new Error('the file did not take all of it');
    fchmodSync(file, 0o400);
    sync(file);
    // Unlike a rename, this never takes the place of another. The kernel gives a second name
    // only to the owner of a file, so the owner is set after it.
    try {
      linkSync(beside, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    isNamed = true;
    own(file, owner);
    sync(file);
    syncFolder(folder);
    return true;
  } catch (error) {
    // This run named it a moment ago, and no key was made under it yet.
    if (isNamed) rmSync(path);
    throw error;
  } finally {
    key.fill(0);
    line.fill(0);
    closeSync(file);
    rmSync(beside);
  }
}

/**
 * Makes the root of the key service, once in the life of its database: under a second one no
 * key of the first would open. It says one line, and returns the status of the program.
 */
export function makeRoot(
  words: readonly string[],
  say: (line: string) => void,
  options: RootOptions = {},
): number {
  const told = (line: string, status: number): number => {
    say(`root: ${line}\n`);
    return status;
  };
  if (words.length !== 1 || words[0] !== 'make') return told('give the one word make', 2);
  try {
    const isMade = write({
      ...place,
      random: randomFillSync,
      write: writeSync,
      sync: fsyncSync,
      own: (file, owner) => {
        fchownSync(file, owner, owner);
      },
      ...options,
    });
    return isMade ? told('made', 0) : told('there already', 1);
  } catch {
    return told('it could not be written', 3);
  }
}
