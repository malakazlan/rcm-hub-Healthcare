export type ScanAnswer =
  | { outcome: 'clean' }
  /** The name of the signature: at most 120 characters of A-Z, a-z, 0-9, point, line and hyphen. */
  | { outcome: 'found'; name: string }
  | {
      outcome: 'refused';
      reason:
        | 'over_limit'
        | 'encrypted'
        | 'heuristic'
        | 'scanner_error'
        | 'answer_unknown'
        | 'answer_too_long'
        | 'cut_off'
        | 'timed_out';
    }
  | { outcome: 'unavailable'; reason: 'no_socket' | 'connect_failed' | 'not_answering' };

export const refused = (
  reason: Extract<ScanAnswer, { outcome: 'refused' }>['reason'],
): ScanAnswer => ({ outcome: 'refused', reason });

/** Reads the scanner's words on a stream, whole. What is not on this list refuses the file. */
export function readAnswer(words: string): ScanAnswer {
  if (words === 'stream: OK') return { outcome: 'clean' };
  if (words.endsWith(' ERROR')) return refused('scanner_error');
  // The scanner adds the last word to a signature that is not of its makers.
  const pattern = /^stream: ([A-Za-z0-9._-]{1,120}?)(?:\.UNOFFICIAL)? FOUND$/;
  const name = pattern.exec(words)?.[1];
  if (name === undefined) return refused('answer_unknown');
  if (name.startsWith('Heuristics.Encrypted')) return refused('encrypted');
  if (name.startsWith('Heuristics.Limits.Exceeded')) return refused('over_limit');
  if (name.startsWith('Heuristics.')) return refused('heuristic');
  return { outcome: 'found', name };
}
