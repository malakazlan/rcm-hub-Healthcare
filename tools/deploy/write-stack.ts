import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderStack } from './stack-file.ts';
import { faultsOfValues } from './stack-values.ts';
import { stack } from './stack.ts';

/**
 * `pnpm deploy:stack` writes the Compose file. Listed in tools/structure/generated.json: the
 * commit hook runs this and compares. `pnpm deploy:stack check` holds the four values of the
 * environment against the form that each must have, before a deployment uses them.
 */
const words = process.argv.slice(2);
if (words.length === 0) {
  writeFileSync(join(import.meta.dirname, '../../deploy/compose.yaml'), renderStack(stack));
} else if (words.join(' ') === 'check') {
  const faults = faultsOfValues(process.env);
  for (const fault of faults) console.error(`deploy:stack: ${fault}`);
  if (faults.length === 0) console.log('deploy:stack: the four values have the right form');
  process.exitCode = faults.length === 0 ? 0 : 1;
} else {
  console.error('deploy:stack: say nothing to write the file, or `check` to hold its four values');
  process.exitCode = 2;
}
