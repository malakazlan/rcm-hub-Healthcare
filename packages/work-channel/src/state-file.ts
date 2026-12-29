/**
 * A file in which a program says every few seconds whether it works, for the health command
 * beside it. A program that is held says nothing, and what it said last grows old.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { withCode } from './settings.ts';

/** How long a word is believed, in the billionths of a second of the machine's own clock. */
const believed = 15_000_000_000n;

export interface StateFile {
  /** A write that fails is not told of: what was said last grows old. */
  write: (isReady: boolean) => void;
  remove: () => void;
}

/**
 * The file of a program, which says at first that it is not ready. A program that cannot
 * say how it does would be taken for one that does not work, so it refuses to start.
 */
export function stateFile(path: string): StateFile {
  const put = (isReady: boolean): void => {
    const next = `${path}.next`;
    // The clock that runs since the start of the machine is one for all its processes.
    const text = `${isReady ? 'ready' : 'unready'} ${String(process.hrtime.bigint())}\n`;
    writeFileSync(next, text, { mode: 0o600 });
    // In one move: whoever reads finds the one or the other, whole.
    renameSync(next, path);
  };
  try {
    put(false);
  } catch {
    throw withCode('setting.state_file', 'the file of the state cannot be written');
  }
  return {
    write: (isReady) => {
      try {
        put(isReady);
      } catch {
        // Told by the health command, which finds an old word.
      }
    },
    remove: () => {
      rmSync(path, { force: true });
    },
  };
}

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
