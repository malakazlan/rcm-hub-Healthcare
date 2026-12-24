import { git, gitPaths, repoRoot, tryGit } from '../check/git.ts';
import { describeFinding, findSecrets, secretsFix } from '../check/secrets.ts';
import {
  generatedRefusal,
  isSameAsOnMain,
  isStagedAsGenerated,
  migrationRefusal,
} from './protected-files.ts';

const root = repoRoot();
const refusals = [...branchRefusals(), ...stagedPaths().flatMap(migrationRefusals)];
for (const path of stagedPaths('--diff-filter=d')) {
  refusals.push(...generatedRefusals(path), ...secretRefusals(path));
}

for (const refusal of refusals) console.error(`commit refused: ${refusal}`);
if (refusals.length > 0) process.exitCode = 1;

function stagedPaths(...options: string[]): string[] {
  return gitPaths(root, 'diff', '--cached', '-z', '--name-only', '--no-renames', ...options);
}

function branchRefusals(): string[] {
  const branch = tryGit(root, 'symbolic-ref', '--quiet', '--short', 'HEAD')?.trim();
  return branch === 'main'
    ? ['main changes only by pull request: run `git switch -c <branch>` and commit there']
    : [];
}

function migrationRefusals(path: string): string[] {
  const refusal = migrationRefusal(root, path);
  return refusal === null || isSameAsOnMain(root, path) ? [] : [refusal];
}

function generatedRefusals(path: string): string[] {
  const refusal = generatedRefusal(root, path);
  return refusal === null || isStagedAsGenerated(root, path) ? [] : [refusal];
}

function secretRefusals(path: string): string[] {
  return findSecrets(path, git(root, 'show', `:${path}`)).map(
    (finding) => `${describeFinding(finding)}: ${secretsFix}`,
  );
}
