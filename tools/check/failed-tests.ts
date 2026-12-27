import { inspect } from 'node:util';

interface Told {
  type: string;
  data: { name: string; file?: string; details?: { error?: unknown } };
}

/** A file fails when one of its tests does: that says nothing new. */
const isOnlyItsTests = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { failureType?: unknown }).failureType === 'subtestsFailed';

/** The runner wraps what a test threw; the cause is what a reader needs. */
const shown = (error: unknown): string =>
  inspect(error instanceof Error && error.cause !== undefined ? error.cause : error, {
    depth: 4,
    breakLength: 100,
  });

/**
 * A reporter for `node --test`: each failed test with its file and its error, said when it
 * fails, and one line of counts at the end. A passed test writes nothing: the check shows
 * only the first lines of a failed step, and they must not be dots.
 */
export default async function* failedTests(source: AsyncIterable<Told>): AsyncGenerator<string> {
  let tests = 0;
  let failed = 0;
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = data.details?.error;
    if (type === 'test:fail' && isOnlyItsTests(error)) continue;
    tests += 1;
    if (type === 'test:pass') continue;
    failed += 1;
    const text = shown(error).replaceAll('\n', '\n  ');
    yield `failed: ${data.name}\n  file: ${data.file ?? 'unknown'}\n  ${text}\n\n`;
  }
  yield `tests: ${String(tests)}, failed: ${String(failed)}\n`;
}
