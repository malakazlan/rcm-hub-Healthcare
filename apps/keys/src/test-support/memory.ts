import { closeSync, openSync, readFileSync, readSync } from 'node:fs';

/** The most that is read at once. What stands across two reads is found by the second. */
const step = 4_194_304;
const overlap = 256;

/**
 * How often each of these stands in the memory of a process, by all that it may read itself.
 * Only for Linux, and for a process that this one started.
 */
export function foundIn(pid: number, wanted: Map<string, Uint8Array>): Map<string, number> {
  const found = new Map([...wanted.keys()].map((name) => [name, 0]));
  const regions = readFileSync(`/proc/${String(pid)}/maps`, 'latin1').matchAll(
    /^([0-9a-f]+)-([0-9a-f]+) r\S* .*$/gm,
  );
  const memory = openSync(`/proc/${String(pid)}/mem`, 'r');
  const bytes = Buffer.alloc(step + overlap);
  try {
    for (const [line, from = '', to = ''] of regions) {
      // Pages of the kernel, which cannot be read this way.
      if (/\[vvar|\[vsyscall/.test(line)) continue;
      const end = Number.parseInt(to, 16);
      for (let start = Number.parseInt(from, 16); start < end; start += step) {
        let length: number;
        try {
          length = readSync(memory, bytes, 0, Math.min(bytes.length, end - start), start);
        } catch (error) {
          // It was given back meanwhile.
          if ((error as NodeJS.ErrnoException).code === 'EIO') continue;
          throw error;
        }
        const read = bytes.subarray(0, length);
        for (const [name, one] of wanted) {
          for (let at = read.indexOf(one); at !== -1; at = read.indexOf(one, at + 1)) {
            if (at < step) found.set(name, (found.get(name) ?? 0) + 1);
          }
        }
      }
    }
  } finally {
    closeSync(memory);
  }
  return found;
}
