import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safely } from './safely.ts';

const root = resolve(import.meta.dirname, '../../..');
const keptFrames = 2;

/** What may be known of an error. Its message, cause and other properties can hold a value. */
export interface Failure {
  class: string;
  code: unknown;
  frames: string[];
}

export function describeFailure(error: unknown): Failure {
  const thrown = Object(error) as { code?: unknown; message?: unknown; stack?: unknown };
  return {
    class: className(error),
    code: safely(() => thrown.code),
    frames: ownFrames(
      safely(() => thrown.stack),
      safely(() => thrown.message),
    ),
  };
}

/** The first 16 hex characters of a hash that equal errors share. */
export const fingerprintOf = (name: string, frames: string[]): string =>
  createHash('sha256')
    .update([name, ...frames].join('\n'))
    .digest('hex')
    .slice(0, 16);

/** From the class itself: the `name` of an error is a property that anyone can set. */
function className(error: unknown): string {
  if (typeof error !== 'object' || error === null) return typeof error;
  const name = safely(
    () => (Object.getPrototypeOf(error) as { constructor: { name: unknown } }).constructor.name,
  );
  return typeof name === 'string' ? name : 'unknown';
}

/** File and line of the first frames in our own files, relative to the root. */
function ownFrames(stack: unknown, message: unknown): string[] {
  if (typeof stack !== 'string') return [];
  // The stack repeats the message, which may hold lines that look like frames.
  const start = typeof message === 'string' ? stack.indexOf(message) : -1;
  const header = start < 0 ? 0 : start + String(message).length;
  return stack
    .slice(header)
    .split('\n')
    .map(ownFrame)
    .filter((frame) => frame !== null)
    .slice(0, keptFrames);
}

function ownFrame(line: string): string | null {
  const [, url, lineNumber] =
    /^\s+at (?:.* \(|async )?(file:\/\/.+):(\d{1,6}):\d+\)?$/.exec(line) ?? [];
  if (url === undefined || lineNumber === undefined) return null;
  const file = safely(() => fileURLToPath(url));
  if (file === undefined) return null;
  const path = relative(root, file).replaceAll('\\', '/');
  const isOurs = !/^\.\.\/|^[a-z]:|(?:^|\/)node_modules\//i.test(path);
  // Only the name of a real file is written, whatever the stack says.
  return isOurs && existsSync(join(root, path)) ? `${path}:${lineNumber}` : null;
}
