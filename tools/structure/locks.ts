/**
 * The lock clauses of SQL that a text holds, by name, in the order they stand in it. Rows
 * are locked in one order through one helper (record 055), so one of these in any other
 * file is a lock outside the order. Not seen: a clause put together from pieces of text,
 * or with an SQL comment inside it.
 */
const clauses: [string | null, RegExp][] = [
  [null, /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/gi],
  [null, /\bFOR\s+(?:KEY\s+)?SHARE\b/gi],
  // With the word TABLE, or without it before a name with its schema.
  ['LOCK TABLE', /\bLOCK\s+(?:TABLE\b|(?:ONLY\s+)?"?[a-z_]+"?\.["a-z_])/gi],
  // In capitals before anything else: "the lock order" is a sentence, LOCK CLAIM is not.
  ['LOCK TABLE', /\bLOCK\s+(?:ONLY\s+)?[A-Za-z_"$]/g],
  ['pg_advisory', /\bpg_(?:try_)?advisory/gi],
];

/**
 * The head of a policy for updates, up to its command, which has the words of a lock and
 * names the statements the policy judges. What must follow it can follow no lock on rows.
 */
const updatePolicy =
  /\bCREATE\s+POLICY\s+(?:\w+|"[^"]+")\s+ON\s+[\w."]+(?:\s+AS\s+\w+)?\s+FOR\s+UPDATE(?=\s+(?:TO|USING|WITH\s+CHECK)\b)/gi;

export function lockClauses(text: string): string[] {
  const found = new Map<number, string>();
  // As long as before, so that what is found keeps its place in the order.
  const read = text.replaceAll(updatePolicy, (head) => ';'.repeat(head.length));
  for (const [name, clause] of clauses) {
    for (const match of read.matchAll(clause)) {
      found.set(match.index, name ?? match[0].replace(/\s+/g, ' ').toUpperCase());
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([, name]) => name);
}

/** Whether a file of the repository is read for lock clauses: sources and SQL, not tests. */
export const isLockScanned = (path: string): boolean =>
  /^(?:apps|packages|workers|tools)\/.*\.(?:[cm]?[jt]s|[jt]sx|sql)$/.test(path) &&
  !/\.test\.[a-z]+$/.test(path) &&
  !path.includes('/test-support/');
