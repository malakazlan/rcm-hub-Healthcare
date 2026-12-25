import { repoRoot } from '../check/git.ts';
import { runTool } from '../check/run-tool.ts';
import { editedPath } from './edited-path.ts';

const root = repoRoot();
const { passed, output } = runTool(root, 'prettier', [
  '--write',
  '--ignore-unknown',
  '--log-level=warn',
  '--',
  editedPath(root),
]);

if (!passed) {
  console.error(output.trim());
  process.exitCode = 1;
}
