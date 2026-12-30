import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, lutimes, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

export class CacheError extends Error {
  readonly reason: 'too_large';

  constructor(reason: 'too_large') {
    super(`page.cache.${reason}`);
    this.reason = reason;
  }
}

/**
 * The pictures that were drawn, until their room is needed. Nothing is lost with it. A picture
 * stands under a key that says of what it was drawn, and its path is made of that key alone.
 */
export interface PageCache {
  /** How many bytes the picture of this key has, or null. It counts as used from now. */
  find: (key: string) => Promise<number | null>;
  /** The picture of this key, to read and to close, or null. */
  open: (key: string) => Promise<FileHandle | null>;
  /** Puts a picture in, and those that were used longest ago out when there is no room. */
  put: (key: string, picture: Uint8Array) => Promise<void>;
  drop: (key: string) => Promise<void>;
  clear: () => Promise<void>;
}

/** What is left of the bytes after others were put out, so that not each picture puts one out. */
const leftOver = 0.9;

export function pageCache({ directory, bytes }: { directory: string; bytes: number }): PageCache {
  const placeOf = (key: string): { folder: string; path: string } => {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('that is not the key of a picture');
    const folder = join(directory, key.slice(0, 2));
    return { folder, path: join(folder, `${key}.png`) };
  };

  /** The files on both levels. One can be put out by another request while they are read. */
  async function held(): Promise<{ path: string; size: number; used: number }[]> {
    const found = [];
    for (const folder of await namesIn(directory)) {
      for (const name of await namesIn(join(directory, folder))) {
        const path = join(directory, folder, name);
        const file = await orNull(lstat(path));
        if (file?.isFile()) found.push({ path, size: file.size, used: file.mtimeMs });
      }
    }
    return found;
  }

  async function evict(justPut: string): Promise<void> {
    const files = await held();
    let sum = files.reduce((all, { size }) => all + size, 0);
    if (sum <= bytes) return;
    for (const { path, size } of files.sort((one, other) => one.used - other.used)) {
      if (sum <= bytes * leftOver) return;
      if (path === justPut) continue;
      await rm(path, { force: true });
      sum -= size;
    }
  }

  return {
    async find(key) {
      const { path } = placeOf(key);
      const file = await orNull(lstat(path));
      if (!file?.isFile()) return null;
      const now = new Date();
      await orNull(lutimes(path, now, now));
      return file.size;
    },
    async open(key) {
      const { path } = placeOf(key);
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const file = await orNull(open(path, flags));
      if (file === null || (await file.stat()).isFile()) return file;
      await file.close();
      return null;
    },
    async put(key, picture) {
      const { folder, path } = placeOf(key);
      if (picture.length > bytes) throw new CacheError('too_large');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const half = `${path}.${randomUUID()}`;
      try {
        await writeFile(half, picture, { flag: 'wx', mode: 0o600 });
        await rename(half, path);
      } catch (error) {
        await rm(half, { force: true });
        throw error;
      }
      await evict(path);
    },
    drop: (key) => rm(placeOf(key).path, { force: true }),
    async clear() {
      for (const folder of await namesIn(directory)) {
        await rm(join(directory, folder), { recursive: true, force: true });
      }
    },
  };
}

const namesIn = async (folder: string): Promise<string[]> => (await orNull(readdir(folder))) ?? [];

/** What is not there, or is no longer, is null. */
async function orNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch {
    return null;
  }
}
