import { constants, statSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { ObjectStoreError } from './error.ts';

/**
 * Where objects are kept, each under a name of its own. These five calls are all the product
 * asks of a store, so that another can stand behind them (ADR 029).
 */
export interface ObjectStore {
  /** Writes a new object. It answers when the bytes are on disk, and never writes over one. */
  put: (location: string, source: AsyncIterable<Uint8Array>) => Promise<{ size: number }>;
  /** The bytes of an object, in pieces of any size. `not_found` comes with the first. */
  get: (location: string) => AsyncIterable<Uint8Array>;
  /** The size of an object, or null when there is none. */
  head: (location: string) => Promise<{ size: number } | null>;
  /** Removes an object. One that is not there is removed already. */
  delete: (location: string) => Promise<void>;
  /**
   * The locations that begin with these 0 to 2 characters, sorted. It reads the directories
   * whole, for a store of a size a person looks through: what the product knows of millions
   * of objects it reads from its rows.
   */
  list: (prefix?: string) => Promise<string[]>;
}

const locationForm = /^[0-9a-f]{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const prefixForm = /^[0-9a-f]{0,2}$/;
const folderForm = /^[0-9a-f]{2}$/;

const codeOf = (error: unknown): string | null => {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' ? code : null;
};

/** Work on the disk, whose errors name the path: only their code leaves here. */
async function onDisk<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ObjectStoreError ? error : new ObjectStoreError('io', codeOf(error));
  }
}

/** The path under the root. A second wall behind the form of a location. */
export function inside(root: string, location: string): string {
  const path = resolve(root, location);
  if (path === root || !path.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new ObjectStoreError('bad_location');
  }
  return path;
}

/** What stands at a path, itself and not what it points to, or null for nothing. */
async function standing(path: string): Promise<Stats | null> {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) throw new ObjectStoreError('io', 'ELOOP');
    return stats;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
}

/** The object at a path, or null for none. Neither it nor its directory may be a symlink. */
async function objectAt(path: string): Promise<Stats | null> {
  if ((await standing(dirname(path))) === null) return null;
  const stats = await standing(path);
  if (stats !== null && !stats.isFile()) throw new ObjectStoreError('io');
  return stats;
}

/** A directory under the root, never the root itself: one that is gone is not made again. */
async function makeDirectory(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    // Made by another put in between.
    if (codeOf(error) !== 'EEXIST') throw error;
  }
}

/** Puts the names in a directory on disk. Windows has no such call, and refuses to open one. */
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** A new file for the bytes of a put. A put under way, or one that was cut, holds the name. */
async function begun(partial: string): Promise<FileHandle> {
  try {
    return await open(partial, 'wx');
  } catch (error) {
    throw codeOf(error) === 'EEXIST' ? new ObjectStoreError('exists') : error;
  }
}

async function put(
  root: string,
  path: string,
  source: AsyncIterable<Uint8Array>,
): Promise<{ size: number }> {
  const directory = dirname(path);
  const partial = join(directory, `.${path.slice(directory.length + 1)}.put`);
  const file = await onDisk(async () => {
    if ((await standing(directory)) === null) await makeDirectory(directory);
    return begun(partial);
  });

  let size = 0;
  /** Where the bytes stand now, for a put that fails. */
  let at = partial;
  try {
    try {
      // Asked when the name of the put is held: from here on no other put can give it.
      if ((await onDisk(() => objectAt(path))) !== null) throw new ObjectStoreError('exists');
      for await (const chunk of source) {
        await onDisk(() => file.writeFile(chunk));
        size += chunk.length;
      }
      await onDisk(() => file.sync());
    } finally {
      await onDisk(() => file.close());
    }
    await onDisk(async () => {
      await rename(partial, path);
      at = path;
      await syncDirectory(directory);
      // The directory itself may be new.
      await syncDirectory(root);
    });
    return { size };
  } catch (error) {
    // The first error is the one to tell.
    await rm(at, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function* get(path: string): AsyncGenerator<Uint8Array> {
  const file = await onDisk(async () => {
    if ((await objectAt(path)) === null) throw new ObjectStoreError('not_found');
    // Not through a symlink that was put there since. Windows has no such flag, where it is
    // undefined and changes nothing.
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  });
  try {
    for await (const chunk of file.createReadStream()) yield chunk as Uint8Array;
  } catch (error) {
    throw new ObjectStoreError('io', codeOf(error));
  }
}

async function list(root: string, prefix: string): Promise<string[]> {
  const folders = (await readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && folderForm.test(entry.name) && entry.name.startsWith(prefix),
  );
  const locations: string[] = [];
  for (const { name } of folders) {
    for (const entry of await readdir(join(root, name), { withFileTypes: true })) {
      const location = `${name}/${entry.name}`;
      if (entry.isFile() && locationForm.test(location)) locations.push(location);
    }
  }
  return locations.sort();
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The store on a directory that is there, named by its absolute path. */
export function directoryStore(root: string): ObjectStore {
  if (!isAbsolute(root) || !isDirectory(root)) throw new ObjectStoreError('bad_root');
  const top = resolve(root);
  const pathOf = (location: string): string => {
    if (typeof location !== 'string' || !locationForm.test(location)) {
      throw new ObjectStoreError('bad_location');
    }
    return inside(top, location);
  };

  return {
    put: async (location, source) => put(top, pathOf(location), source),
    get: (location) => get(pathOf(location)),
    head: async (location) => {
      const path = pathOf(location);
      const stats = await onDisk(() => objectAt(path));
      return stats === null ? null : { size: stats.size };
    },
    delete: async (location) => {
      const path = pathOf(location);
      await onDisk(async () => {
        if ((await objectAt(path)) !== null) await rm(path, { force: true });
      });
    },
    list: async (prefix = '') => {
      if (!prefixForm.test(prefix)) throw new ObjectStoreError('bad_location');
      return onDisk(() => list(top, prefix));
    },
  };
}
