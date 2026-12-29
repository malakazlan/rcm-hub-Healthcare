import { constants } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

/** The bytes that the row of an upload counts are not in the quarantine. */
export class ChunksMissing extends Error {
  constructor() {
    super('the chunks of an upload are not in the quarantine');
  }
}

/** The one file of an upload in the quarantine. No name that a person gave is in its path. */
export interface ChunkFile {
  /** Puts bytes at the place where the row of the upload ends, and on the disk. */
  write: (offset: number, bytes: Uint8Array) => Promise<void>;
  /** The first bytes of the file, this many. */
  read: (size: number) => AsyncIterable<Uint8Array>;
  remove: () => Promise<void>;
}

const { O_RDONLY, O_RDWR, O_CREAT, O_NOFOLLOW } = constants;

/** The file at a path, never through a symbolic link. */
async function opened(path: string, flags: number): Promise<FileHandle> {
  try {
    return await open(path, flags | O_NOFOLLOW, 0o600);
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new ChunksMissing() : error;
  }
}

/** Puts the name of a new file on the disk. Windows has no such call. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function chunkFile(directory: string, upload: string): ChunkFile {
  const path = join(directory, `${upload}.chunks`);

  return {
    write: async (offset, bytes) => {
      const isFirst = offset === 0;
      const file = await opened(path, isFirst ? O_RDWR | O_CREAT : O_RDWR);
      try {
        // Bytes past the offset are of a chunk that was undone: they are written over.
        if ((await file.stat()).size < offset) throw new ChunksMissing();
        let done = 0;
        while (done < bytes.length) {
          const { bytesWritten } = await file.write(
            bytes,
            done,
            bytes.length - done,
            offset + done,
          );
          done += bytesWritten;
        }
        await file.sync();
      } finally {
        await file.close();
      }
      if (isFirst) await syncDirectory(directory);
    },

    read: async function* (size) {
      const file = await opened(path, O_RDONLY);
      let read = 0;
      for await (const part of file.createReadStream({ start: 0, end: size - 1 })) {
        const bytes = part as Uint8Array;
        read += bytes.length;
        yield bytes;
      }
      if (read !== size) throw new ChunksMissing();
    },

    remove: () => rm(path, { force: true }),
  };
}
