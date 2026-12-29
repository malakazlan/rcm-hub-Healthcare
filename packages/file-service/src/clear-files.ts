import { constants, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { entryFile, names } from '@rcm/file-child-contract';

/** The clear bytes of one step: the received file, and the entries that its child unpacked. */
export interface ClearFiles {
  file: string;
  entry: (number: number) => string;
  /** Writes the received file. */
  write: (bytes: AsyncIterable<Uint8Array>) => Promise<void>;
  /** Takes one entry out of the output of a child, or throws when no file of this size is there. */
  take: (outputDir: string, number: number, size: number) => Promise<void>;
  remove: () => Promise<void>;
}

/** The directory of a step under the root of the runner, empty whatever an earlier run left. */
export async function clearFiles(root: string, step: string): Promise<ClearFiles> {
  const folder = join(root, step);
  const remove = (): Promise<void> => rm(folder, { recursive: true, force: true });
  await remove();
  await mkdir(folder, { mode: 0o700 });
  await mkdir(join(folder, names.entries), { mode: 0o700 });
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
    remove,
  };
}

/** The bytes of a clear file, which is closed when the reading ends or is given up. */
export async function* bytesOf(path: string): AsyncGenerator<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const piece of file.createReadStream({ autoClose: false })) {
      yield piece as Uint8Array;
    }
  } finally {
    await file.close();
  }
}
