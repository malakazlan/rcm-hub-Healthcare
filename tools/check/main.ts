import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { shardName, type Shard } from './deal-tests.ts';
import { repoRoot } from './git.ts';
import { changed, everything } from './scope.ts';
import { cleanTree, writeStamp } from './stamp.ts';
import { steps, writeFixes, type Step } from './steps.ts';
import { versionWarnings, type VersionLine } from './versions.ts';

const shownLines = 60;

process.exitCode = main();

function main(): number {
  const options = readOptions();
  if (!options) {
    console.error('usage: pnpm check [--all [--shard <k>/<n>]] [--fix]');
    return 2;
  }
  const { shard } = options;
  const started = performance.now();
  const root = repoRoot();
  const treeBefore = cleanTree(root);
  const scope = options.all ? everything(root) : changed(root);
  if (options.fix) writeFixes(root, scope);

  // Only the tests are split. Every other step runs once, in shard 1.
  const left = shard && shard.index > 1 ? steps.filter(({ name }) => name !== 'tests') : [];
  if (shard && left.length > 0) {
    const names = left.map(({ name }) => name).join(', ');
    console.log(`shard ${shardName(shard)} runs the tests only: ${names} are left to shard 1`);
  }

  const failed = steps.filter((step) => !left.includes(step) && !passes(step));
  console.log(`total ${secondsSince(started)}`);
  const versions = readFileSync(join(root, 'versions.json'), 'utf8');
  for (const warning of versionWarnings(
    JSON.parse(versions) as Record<string, VersionLine>,
    new Date(),
  )) {
    console.log(warning);
  }
  // A stamp opens the push, and a part of the check must not.
  if (shard) console.log(`shard ${shardName(shard)} is a part of the check: no stamp is written`);
  if (failed.length > 0) return 1;
  if (shard) return 0;

  const tree = cleanTree(root);
  if (tree !== null && tree === treeBefore) writeStamp(root, tree);
  else
    console.log(
      'passed with uncommitted changes: commit, then run `pnpm check` again before pushing',
    );
  return 0;

  function passes(step: Step): boolean {
    const stepStarted = performance.now();
    const { passed, output } = step.run(root, scope, shard);
    console.log(`${passed ? 'PASS' : 'FAIL'} ${step.name} ${secondsSince(stepStarted)}`);
    if (!passed) {
      const lines = output.trim().split(/\r?\n/);
      console.log(lines.slice(0, shownLines).join('\n'));
      // Said, so that nobody takes the part for the whole.
      if (lines.length > shownLines) {
        console.log(`... ${String(lines.length - shownLines)} more lines not shown`);
      }
      console.log(`fix: ${step.fix}`);
    }
    return passed;
  }
}

function readOptions(): { all: boolean; fix: boolean; shard: Shard | null } | null {
  try {
    const { values } = parseArgs({
      options: {
        all: { type: 'boolean', default: false },
        fix: { type: 'boolean', default: false },
        shard: { type: 'string', multiple: true },
      },
    });
    const { all, fix, shard: given } = values;
    if (given === undefined) return { all, fix, shard: null };
    const [, index, total] = /^([1-8])\/([1-8])$/.exec(given.join(' ')) ?? [];
    const shard = { index: Number(index), total: Number(total) };
    return all && shard.index <= shard.total ? { all, fix, shard } : null;
  } catch {
    return null;
  }
}

function secondsSince(start: number): string {
  return `${((performance.now() - start) / 1000).toFixed(1)}s`;
}
