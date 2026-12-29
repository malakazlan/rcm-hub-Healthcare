import type { LeafKeys } from './answer.ts';

const minute = 60_000;
/** How old the keys of a firm are when they are fetched again, and when they are dropped. */
const refreshAfter = 5 * minute;
const holdFor = 120 * minute;
/** The least time between two looks for versions of a firm that are not held. */
const lookEvery = 10_000;
const sweepEvery = minute;
const mostFirms = 10_000;

export interface HeldKeys {
  ask: (firm: string, wanted?: { kind: 'data' | 'hash'; version: number }) => Promise<LeafKeys>;
  /** Looks for a version that the last answer did not hold, for the next who asks. */
  look: (firm: string) => void;
  /** Drops them all, and gives none any more. */
  drop: () => void;
}

interface Held {
  keys: LeafKeys & { ok: true };
  /** When the last good fetch began. */
  fetchedAt: number;
  lookedAt: number;
}

const unavailable: LeafKeys = Object.freeze({ ok: false, reason: 'unavailable' });

/**
 * The keys of each firm, for a limited time. The runtime cannot overwrite the bytes of a key
 * object: what this can do is to drop the last reference to it, and the bytes go when the
 * runtime collects it.
 *
 * `fetch` answers `unavailable` where it has no answer, and does not throw.
 */
export function heldKeys(
  fetch: (firm: string) => Promise<LeafKeys>,
  clock: () => number,
): HeldKeys {
  /** The firm that was asked for longest ago comes first. */
  const firms = new Map<string, Held>();
  const running = new Map<string, Promise<LeafKeys>>();
  let isOver = false;

  // A firm that nobody asks for has no good fetch either, so its age is enough.
  const isOld = ({ fetchedAt }: Held): boolean => clock() - fetchedAt > holdFor;
  const sweep = setInterval(() => {
    for (const [firm, held] of firms) if (isOld(held)) firms.delete(firm);
  }, sweepEvery);
  sweep.unref();

  function keep(firm: string, keys: Held['keys'], fetchedAt: number): void {
    const lookedAt = firms.get(firm)?.lookedAt ?? -Infinity;
    firms.delete(firm);
    firms.set(firm, { keys, fetchedAt, lookedAt });
    const [longestAgo = ''] = firms.keys();
    if (firms.size > mostFirms) firms.delete(longestAgo);
  }

  /** The fetch that runs for the firm, or a new one. */
  function fetched(firm: string): Promise<LeafKeys> {
    const one = running.get(firm);
    if (one !== undefined) return one;
    const began = clock();
    const fresh = fetch(firm).then((answer) => {
      running.delete(firm);
      if (isOver) return unavailable;
      if (answer.ok) keep(firm, answer, began);
      // Only silence leaves what is held. Nothing is held of a refusal.
      else if (answer.reason !== 'unavailable') firms.delete(firm);
      return answer;
    });
    running.set(firm, fresh);
    return fresh;
  }

  /** The same for a version that is not held, unless one was looked for a moment ago. */
  function looked(firm: string, held: Held): Promise<LeafKeys> | undefined {
    const one = running.get(firm);
    if (one !== undefined) return one;
    if (clock() - held.lookedAt < lookEvery) return undefined;
    held.lookedAt = clock();
    return fetched(firm);
  }

  return {
    async ask(firm, wanted) {
      if (isOver) return unavailable;
      const held = firms.get(firm);
      if (held === undefined || isOld(held)) {
        firms.delete(firm);
        return fetched(firm);
      }
      firms.delete(firm);
      firms.set(firm, held);
      if (clock() - held.fetchedAt >= refreshAfter) void fetched(firm);
      if (wanted === undefined || held.keys[wanted.kind].keys.has(wanted.version)) return held.keys;
      const answer = await looked(firm, held);
      return answer === undefined || (!answer.ok && answer.reason === 'unavailable')
        ? held.keys
        : answer;
    },
    look(firm) {
      const held = firms.get(firm);
      if (held !== undefined) void looked(firm, held);
    },
    drop() {
      isOver = true;
      firms.clear();
      clearInterval(sweep);
    },
  };
}
