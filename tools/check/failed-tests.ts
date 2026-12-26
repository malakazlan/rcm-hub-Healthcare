import { inspect } from 'node:util';

interface Told {
  type: string;
  data: { name: string; file?: string; details?: { error?: unknown } };
}

const perLine = 20;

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
 * A reporter for `node --test`: a dot for each test, and at the end every failed test with
 * its file and its error, said when it fails and again at the end. Node's own dot reporter
 * names the failed tests only from 22.24.
 */
export default async function* failedTests(source: AsyncIterable<Told>): AsyncGenerator<string> {
  const failures: string[] = [];
  let inLine = 0;
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = data.details?.error;
    if (type === 'test:fail' && isOnlyItsTests(error)) continue;
    if (type === 'test:fail') {
      const text = shown(error).replaceAll('\n', '\n  ');
      failures.push(`failed: ${data.name}\n  file: ${data.file ?? 'unknown'}\n  ${text}\n`);
    }
    yield type === 'test:pass' ? '.' : 'X';
    inLine += 1;
    // Said at once as well: on the pipeline's Node the end of the output was lost.
    if (type === 'test:fail') {
      yield `\n${failures.at(-1) ?? ''}`;
      inLine = 0;
    } else if (inLine === perLine) {
      yield '\n';
      inLine = 0;
    }
  }
  if (inLine > 0) yield '\n';
  if (failures.length > 0)
    yield `\nfailed tests: ${String(failures.length)}\n${failures.join('\n')}`;
}
