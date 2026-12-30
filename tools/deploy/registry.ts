import { setTimeout as wait } from 'node:timers/promises';

const reasons =
  /unauthorized|denied|forbidden|connection refused|no such host|certificate|timeout/i;

/** Letters or a short number, or a few of them joined: nothing that a credential looks like. */
const plain = /^(?:[a-z]+\d?|\d{1,5})(?:[-/.:'](?:[a-z]+\d?|\d{1,5}))*$/i;
const longestWord = 20;
const longestReason = 500;

/**
 * What is told of a failure at the registry. A registry may repeat in its answer what it was
 * sent, the token included, in any form. So a reason that is not known is told in the words
 * of Docker, but only in those of a plain form and the `names` that this run gave itself.
 * Every other word is struck out. Its last words are kept, where Docker puts the error.
 */
export function reasonAtRegistry(printed: string, token: string, names: string[]): string {
  const known = reasons.exec(printed)?.[0].toLowerCase();
  if (known !== undefined) return known;
  const words = printed.split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return 'Docker printed nothing';
  const told = words.map((word) => {
    const bare = word.replace(/^["'([]+/, '').replace(/["')\],.:;]+$/, '');
    const shown =
      names.includes(bare) ||
      (bare.length <= longestWord && plain.test(bare) && !bare.includes(token));
    return shown ? word : '[struck out]';
  });
  return `Docker said: ${told.join(' ').slice(-longestReason)}`;
}

/** In seconds: 15 in all, for an answer that a registry gives late. */
const waits = [1, 2, 4, 8];

/**
 * Reads what the registry holds, and reads it again after each wait while that fails, for
 * whatever reason. That is safe for a read alone: it changes nothing at the registry, and
 * what it returns is compared with what was pushed. The failure of the last one is thrown.
 */
export async function readAgain(
  read: () => Promise<string>,
  signal: AbortSignal,
  say: (line: string) => void,
  seconds = waits,
): Promise<string> {
  for (const pause of seconds) {
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      say(`${(error as Error).message}; once more in ${String(pause)} s`);
      await wait(pause * 1000, undefined, { signal });
    }
  }
  return read();
}
