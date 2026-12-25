/**
 * The lock clauses of SQL that a text holds, in the order they stand in it. Rows are
 * locked in one order through one helper (record 055), so one of these in any other
 * source file is a lock outside the order.
 */
const clauses = [
  /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/gi,
  /\bFOR\s+(?:KEY\s+)?SHARE\b/gi,
  /\bLOCK\s+TABLE\b/gi,
  // The statement without the word TABLE. In capitals only: "lock order." is a sentence.
  /\bLOCK\s+(?:ONLY\s+)?[a-z_"]+/g,
  /\bpg_(?:try_)?advisory/gi,
];

export const lockClauses = (text: string): string[] =>
  clauses
    .flatMap((clause) => [...text.matchAll(clause)])
    .sort((a, b) => a.index - b.index)
    .map(([found]) => found.replace(/\s+/g, ' '));
