import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { entryFile, names } from '@rcm/file-child-contract';

/** The clear bytes of one run of a step: the received file, and the entries that its child unpacked. */
export interface ClearFiles {
  file: string;
  entry: (number: number) => string;
  /** Writes the received file. */
  write: (bytes: AsyncIterable<Uint8Array>) => Promise<void>;
  /** Takes one entry out of the output of a child, or throws when no file of this size is there. */
  take: (outputDir: string, number: number, size: number) => Promise<void>;
  /** The path of a directory of this name, which the first call for it makes. */
  folder: (name: string) => Promise<string>;
  remove: () => Promise<void>;
}

/**
 * A directory of this run alone, under that of its step. A run whose lease ended can still be
 * at work when the next one starts: no run touches the directory of another.
 */
export async function clearFiles(root: string, step: string): Promise<ClearFiles> {
  const ofStep = join(root, step);
  const folder = join(ofStep, randomUUID());
  // In one call: the last run before this one can take the directory of the step away.
  await mkdir(join(folder, names.entries), { recursive: true, mode: 0o700 });
  const file = join(folder, names.input);
  const entry = (number: number): string => join(folder, entryFile(number));
  return {
    file,
    entry,
    write: (bytes) => pipeline(bytes, createWriteStream(file, { flags: 'wx', mode: 0o600 })),
    take: async (outputDir, number, size) => {
      const from = join(outputDir, entryFile(number));
      // A child can leave a link or a pipe under the name.
      const found = await lstat(from);
      if (!found.isFile() || found.size !== size) throw new Error('file.check.entry_not_there');
      await rename(from, entry(number));
      await chmod(entry(number), 0o600);
    },
    folder: async (name) => {
      const path = join(folder, name);
      await mkdir(path, { recursive: true, mode: 0o700 });
      return path;
    },
    remove: async () => {
      await rm(folder, { recursive: true, force: true });
      // It goes with the last run in it.
      await rmdir(ofStep).catch((error: unknown) => {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error;
      });
    },
  };
}

/** The bytes of a clear file, or this range of them. It is closed when the reading ends. */
export async function* bytesOf(
  path: string,
  range: { start?: number; end?: number } = {},
): AsyncGenerator<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const piece of file.createReadStream({ ...range, autoClose: false })) {
      yield piece as Uint8Array;
    }
  } finally {
    await file.close();
  }
}
