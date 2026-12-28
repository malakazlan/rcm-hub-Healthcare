import { writeSync } from 'node:fs';

const output = 1;

/**
 * Writes a text to the output of the process before it returns, or throws. The stream of the
 * runtime would tell of a failure later, when the key that needed its line is gone.
 */
export function writeOutput(text: string, write: typeof writeSync = writeSync): void {
  const bytes = Buffer.from(text);
  if (write(output, bytes) !== bytes.length) throw new Error('the output did not take all of it');
}
