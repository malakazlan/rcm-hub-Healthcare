import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dealTests, shardName, type Shard } from './deal-tests.ts';
import { describePastFinding, findSecretsInHistory } from './history.ts';
import { runNode, runNodeAtOnce, runTool, type Outcome } from './run-tool.ts';
import { repoFiles, type Scope } from './scope.ts';
import { describeFinding, findSecrets, secretsFix } from './secrets.ts';
import { typeProjects } from './type-projects.ts';

export interface Step {
  name: string;
  /** What to do when the step fails, in one line. */
  fix: string;
  run: (root: string, scope: Scope, shard: Shard | null) => Outcome;
}

const nothingToDo: Outcome = { passed: true, output: '' };
const structureTests = 'tools/structure/';

export const steps: Step[] = [
  {
    name: 'format',
    fix: 'run `pnpm check --fix`',
    run: (root, scope) => prettier(root, scope, '--check'),
  },
  {
    name: 'lint',
    fix: 'run `pnpm check --fix`, then correct by hand what is still listed',
    run: (root, scope) => eslint(root, scope),
  },
  {
    name: 'types',
    fix: 'correct the types at the places listed; `pnpm exec tsc -p <tsconfig.json>` prints the list of one project',
    run: (root) => typeCheck(root),
  },
  {
    name: 'tests',
    fix: 'correct the code, not the test, unless the specification changed; `node --test <file>` runs one file',
    run: (root, scope, shard) => {
      const tests = testsOf(root, scope);
      if (!shard) return nodeTests(root, tests);
      const { heavy, others } = dealTests(shard, tests);
      // Three files at once, as Node does by itself on the pipeline, but no three heavy ones.
      const runs = [
        { atOnce: 2, files: heavy },
        { atOnce: 1, files: others },
      ].filter(({ files }) => files.length > 0);
      // Nothing to run is no success here: it would say that a part passed that is not there.
      return runs.length === 0
        ? { passed: false, output: `no test file is in shard ${shardName(shard)}` }
        : runNodeAtOnce(
            root,
            runs.map(({ atOnce, files }) => [
              ...testOptions,
              `--test-concurrency=${String(atOnce)}`,
              ...files,
            ]),
          );
    },
  },
  {
    name: 'structure',
    fix: 'follow the message of the failed test; the rules are in tools/structure',
    run: (root) =>
      nodeTests(
        root,
        testFiles(root).filter((path) => path.startsWith(structureTests)),
      ),
  },
  {
    name: 'secrets',
    fix:
      `${secretsFix}. If a commit holds it, replace the secret at its issuer, ` +
      'then remove the commit from the branch before it is pushed',
    run: (root, scope) => {
      const present = scope.files.flatMap((file) =>
        findSecrets(file, readFileSync(join(root, file), 'utf8')),
      );
      const findings = [
        ...present.map(describeFinding),
        ...findSecretsInHistory(root).map(describePastFinding),
      ];
      return { passed: findings.length === 0, output: findings.join('\n') };
    },
  },
];

/** Writes what the tools can correct. What they cannot is reported by the steps. */
export function writeFixes(root: string, scope: Scope): void {
  eslint(root, scope, '--fix');
  prettier(root, scope, '--write');
}

function prettier(root: string, scope: Scope, mode: '--check' | '--write'): Outcome {
  const paths = scope.everything ? ['.'] : scope.files;
  if (paths.length === 0) return nothingToDo;
  return runTool(root, 'prettier', [mode, '--ignore-unknown', '--log-level=warn', '--', ...paths]);
}

function eslint(root: string, scope: Scope, ...options: string[]): Outcome {
  const paths = scope.everything
    ? ['.']
    : scope.files.filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  if (paths.length === 0) return nothingToDo;
  return runTool(root, 'eslint', [
    ...options,
    '--max-warnings=0',
    '--no-warn-ignored',
    '--',
    ...paths,
  ]);
}

function typeCheck(root: string): Outcome {
  const results = typeProjects(repoFiles(root)).map((project) =>
    runTool(root, 'tsc', ['--pretty', 'false', '--project', project]),
  );
  return {
    passed: results.every(({ passed }) => passed),
    output: results.map(({ output }) => output).join(''),
  };
}

// Each failed test with its file and its error, then one line of counts.
const testOptions = [
  '--test',
  `--test-reporter=${pathToFileURL(join(import.meta.dirname, 'failed-tests.ts')).href}`,
];

function nodeTests(root: string, files: string[]): Outcome {
  if (files.length === 0) return nothingToDo;
  return runNode(root, [...testOptions, ...files]);
}

const testFiles = (root: string): string[] =>
  repoFiles(root).filter((path) => path.endsWith('.test.ts'));

function testsOf(root: string, scope: Scope): string[] {
  const tests = testFiles(root).filter((path) => !path.startsWith(structureTests));
  const packages = scope.touched.map(packageOf);
  // A file outside every package, such as package.json, can change the result of any test.
  if (scope.everything || packages.includes(null)) return tests;
  return tests.filter((path) => packages.includes(packageOf(path)));
}

/** `apps/web/src/a.ts` belongs to `apps/web`; a file at the root belongs to no package. */
const packageOf = (path: string): string | null =>
  /^(?:apps|packages|workers|tools)\/[^/]+(?=\/)/.exec(path)?.[0] ?? null;
