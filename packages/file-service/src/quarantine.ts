import { statfs } from 'node:fs/promises';
import type { Quarantine } from './ports.ts';

/** The quarantine on a directory that is there, with the disk under it. */
export const directoryQuarantine = (directory: string): Quarantine => ({
  directory,
  space: async () => {
    const { bavail, blocks, bsize } = await statfs(directory);
    return { free: bavail * bsize, size: blocks * bsize };
  },
});
