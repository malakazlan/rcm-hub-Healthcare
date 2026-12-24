import { repoRoot } from '../check/git.ts';
import { editedPath } from './edited-path.ts';
import { generatedRefusal, migrationRefusal } from './protected-files.ts';

const root = repoRoot();
const path = editedPath(root);
const isOutside = path.startsWith('../') || /^[a-z]:/i.test(path);
const refusal = isOutside ? null : (generatedRefusal(root, path) ?? migrationRefusal(root, path));

if (refusal !== null) {
  console.error(`edit refused: ${refusal}`);
  process.exitCode = 2;
}
