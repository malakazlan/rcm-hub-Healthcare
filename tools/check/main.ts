import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { repoRoot } from './git.ts';
import { changed, everything } from './scope.ts';
import { cleanTree, writeStamp } from './stamp.ts';
import { steps, writeFixes, type Step } from './steps.ts';
import { versionWarnings, type VersionLine } from './versions.ts';

const shownLines = 20;

process.exitCode = main();

function main(): number {
  const options = readOptions();
  if (!options) {
    console.error('usage: pnpm check [--all] [--fix]');
    return 2;
  }
  const started = performance.now();
  const root = repoRoot();
  const treeBefore = cleanTree(root);
  const scope = options.all ? everything(root) : changed(root);
  if (options.fix) writeFixes(root, scope);

  const failed = steps.filter((step) => !passes(step));
  console.log(`total ${secondsSince(started)}`);
  const versions = readFileSync(join(root, 'versions.json'), 'utf8');
  for (const warning of versionWarnings(
    JSON.parse(versions) as Record<string, VersionLine>,
    new Date(),
  )) {
    console.log(warning);
  }
  if (failed.length > 0) return 1;

  const tree = cleanTree(root);
  if (tree !== null && tree === treeBefore) writeStamp(root, tree);
  else
    console.log(
      'passed with uncommitted changes: commit, then run `pnpm check` again before pushing',
    );
  return 0;

  function passes(step: Step): boolean {
    const stepStarted = performance.now();
    const { passed, output } = step.run(root, scope);
    console.log(`${passed ? 'PASS' : 'FAIL'} ${step.name} ${secondsSince(stepStarted)}`);
    if (!passed) {
      console.log(output.trim().split(/\r?\n/).slice(0, shownLines).join('\n'));
      console.log(`fix: ${step.fix}`);
    }
    return passed;
  }
}

function readOptions(): { all: boolean; fix: boolean } | null {
  try {
    const { values } = parseArgs({
      options: {
        all: { type: 'boolean', default: false },
        fix: { type: 'boolean', default: false },
      },
    });
    return values;
  } catch {
    return null;
  }
}

function secondsSince(start: number): string {
  return `${((performance.now() - start) / 1000).toFixed(1)}s`;
}
