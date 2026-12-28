import { makeRoot } from './root-run.ts';
import { writeOutput } from './sink.ts';

// `node apps/keys/src/root.ts make`: before the first start, in the volume of the root.
process.title = 'rcm-keys';
process.exitCode = makeRoot(process.argv.slice(2), writeOutput);
