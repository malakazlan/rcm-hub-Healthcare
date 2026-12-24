import { readFileSync } from 'node:fs';
import { repoRoot } from '../check/git.ts';
import { isStamped, treeOf } from '../check/stamp.ts';

const root = repoRoot();

// Git writes one line for each ref: <local ref> <local commit> <remote ref> <remote commit>
const refusals = readFileSync(0, 'utf8')
  .split('\n')
  .filter((line) => line !== '')
  .map(refusalOf)
  .filter((refusal) => refusal !== null);

for (const refusal of refusals) console.error(`push refused: ${refusal}`);
if (refusals.length > 0) process.exitCode = 1;

function refusalOf(line: string): string | null {
  const [localRef = '', commit = '', remoteRef = ''] = line.split(' ');
  if (remoteRef === 'refs/heads/main') {
    return 'main changes only by pull request: push your branch and open one';
  }
  const isDeletion = /^0+$/.test(commit);
  if (isDeletion || isStamped(root, treeOf(root, commit))) return null;
  return `${localRef} did not pass the check: commit everything, run \`pnpm check\`, and push again`;
}
