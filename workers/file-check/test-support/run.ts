import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CheckAnswer, limits, names } from '@rcm/file-child-contract';
import { check } from '../src/check.ts';

export interface Checked {
  answer: CheckAnswer;
  /** The answer as the child wrote it. */
  text: string;
  /** Every file of the output directory but the answer, by its path in it. */
  files: Record<string, Buffer>;
}

/** Gives work two empty directories, and removes them. */
export async function inDirectories<T>(
  work: (input: string, output: string) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'rcm-file-check-'));
  try {
    const [input, output] = [join(root, 'in'), join(root, 'out')];
    mkdirSync(input);
    mkdirSync(output);
    return await work(input, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What the child answers about these bytes, with every file it left. */
export const checked = (bytes: Buffer, declaredSize = bytes.length || 1): Promise<Checked> =>
  inDirectories(async (input, output) => {
    writeFileSync(join(input, names.input), bytes);
    writeFileSync(join(input, names.request), JSON.stringify({ version: 1, declaredSize }));
    await check(input, output);
    return readOutput(output);
  });

export function readOutput(output: string): Checked {
  const path = join(output, names.answer);
  if (statSync(path).size > limits.answer) throw new Error('the answer is over its bound');
  const text = readFileSync(path, 'utf8');
  const files: Record<string, Buffer> = {};
  for (const found of readdirSync(output, { recursive: true, withFileTypes: true })) {
    const file = join(found.parentPath, found.name);
    if (found.isFile() && file !== path) {
      files[file.slice(output.length + 1)] = readFileSync(file);
    }
  }
  const entries = join(output, names.entries);
  if (Object.keys(files).length === 0 && existsSync(entries)) {
    throw new Error('an empty directory of entries is left');
  }
  return { answer: CheckAnswer.parse(JSON.parse(text)), text, files };
}

/** `reason`, or `reason:limit`, of a refusal that left no file; `accepted <kind>` otherwise. */
export async function verdict(bytes: Buffer): Promise<string> {
  const { answer, files } = await checked(bytes);
  if (answer.outcome === 'accepted') return `accepted ${answer.kind}`;
  const left = Object.keys(files);
  if (left.length > 0) return `${answer.reason}, and ${String(left.length)} files left`;
  return answer.limit === undefined ? answer.reason : `${answer.reason}:${answer.limit}`;
}
