/**
 * A file in which a program says every few seconds whether it works, for the health command
 * beside it. A program that is held says nothing, and what it said last grows old.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** How long a word is believed, in the billionths of a second of the machine's own clock. */
const believed = 15_000_000_000n;

export interface StateFile {
  write: (isReady: boolean) => void;
  remove: () => void;
}

export const stateFile = (path: string): StateFile => ({
  write: (isReady) => {
    const next = `${path}.next`;
    // The clock that runs since the start of the machine is one for all its processes.
    const text = `${isReady ? 'ready' : 'unready'} ${String(process.hrtime.bigint())}\n`;
    writeFileSync(next, text, { mode: 0o600 });
    // In one move: whoever reads finds the one or the other, whole.
    renameSync(next, path);
  },
  remove: () => {
    rmSync(path, { force: true });
  },
});

/** Whether the program of this file said lately that it is ready. */
export function isReady(path: string, now = process.hrtime.bigint()): boolean {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return false;
  }
  const at = /^ready (\d{1,20})\n$/.exec(text)?.[1];
  if (at === undefined) return false;
  const age = now - BigInt(at);
  return age >= 0n && age <= believed;
}
