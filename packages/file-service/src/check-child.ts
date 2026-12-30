import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CheckAnswer,
  limitOfRefusal,
  limits,
  names,
  type Entry,
  type RefusalReason,
} from '@rcm/file-child-contract';
import type { Child, Limits, Outcome, Sandbox } from '@rcm/sandbox';
import { bytesOf, type ClearFiles } from './clear-files.ts';

export interface ChildPorts {
  sandbox: Sandbox;
  /** The program of the first child of a file. */
  fileCheckChild: Child;
  childLimits: Limits;
}

/** What the first child of a file may take. The kernel counts its memory as address space. */
export const fileCheckLimits: Limits = {
  seconds: 120,
  memoryBytes: 8 * 1024 ** 3,
  outputBytes: limits.archiveExpanded + 65_536,
  answerBytes: limits.answer,
  processes: 16,
};

/** Runs the first child over the file. The entries of an archive are among the clear files after it. */
export const runFileCheck = (
  { sandbox, fileCheckChild, childLimits }: ChildPorts,
  files: ClearFiles,
  size: number,
): Promise<Outcome<CheckAnswer>> =>
  sandbox.run(
    fileCheckChild,
    {
      input: { path: files.file, request: { version: 1, declaredSize: size } },
      limits: childLimits,
    },
    (outputDir) => answerIn(outputDir, files, size),
  );

/** The answer of a child, or an error when it is none, or tells of what cannot be. */
async function answerIn(outputDir: string, files: ClearFiles, size: number): Promise<CheckAnswer> {
  const said: unknown = JSON.parse(await readFile(join(outputDir, names.answer), 'utf8'));
  // Counted before the contract is asked, which would call an answer with too many no answer.
  const { entries: listed } = Object(said) as { entries?: unknown };
  if (Array.isArray(listed) && listed.length > limits.archiveEntries) {
    return {
      version: 1,
      outcome: 'refused',
      reason: 'over_archive_entries',
      limit: 'archiveEntries',
    };
  }
  const answer = CheckAnswer.parse(said);
  if (answer.outcome === 'refused') return answer;
  if (answer.size !== size) throw new Error('file.check.other_size');
  for (const entry of answer.entries ?? []) {
    if (!isWithin(entry, size)) throw new Error('file.check.entry_not_within');
    await files.take(outputDir, entry.number, entry.size);
    if (!(await isInItsRange(entry, files))) throw new Error('file.check.entry_not_in_range');
  }
  return answer;
}

/**
 * Whether a stored entry is the bytes of its range. One that is deflated is taken at the word
 * of the child: nothing unpacks it outside of a sandbox.
 */
async function isInItsRange(entry: Entry, files: ClearFiles): Promise<boolean> {
  if (entry.method !== 'stored') return true;
  const { start, packedSize, number } = entry;
  // The last byte is one of the range.
  const range = bytesOf(files.file, { start, end: start + packedSize - 1 });
  return (await sha256Of(range)).equals(await sha256Of(bytesOf(files.entry(number))));
}

async function sha256Of(bytes: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const hash = createHash('sha256');
  for await (const piece of bytes) hash.update(piece);
  return hash.digest();
}

const isWithin = ({ method, start, packedSize, size }: Entry, whole: number): boolean =>
  start + packedSize <= whole && (method !== 'stored' || packedSize === size);

/** Why a file is refused that its child refused, in the words of the record and of the child. */
export function refusalOf(reason: RefusalReason): { reason: string; cause: string } {
  const limit = limitOfRefusal[reason];
  if (limit !== undefined) return { reason: 'over_limit', cause: limit };
  const isLater = reason === 'kind_not_yet_accepted';
  return { reason: isLater ? reason : 'not_a_kind', cause: reason };
}
