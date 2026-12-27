import { catalogue, rows, type Rows } from '@rcm/catalogue';
import { isBuild } from '@rcm/logger';
import {
  addressIn,
  applyRows,
  exit,
  migrationAddress,
  rowDifferences,
  runWord,
  Stopped,
  type Environment,
  type Output,
  type Words,
} from '@rcm/schema';
import { actions as productActions } from './actions.ts';
import { operations as productOperations } from './operations.ts';

/** What a release brings into the database. */
export interface Lists {
  operations: readonly unknown[];
  actions: readonly unknown[];
}

/** The rows of the lists, or no rows and only how many problems: a problem quotes its entry. */
function rowsOf({ operations, actions }: Lists): Rows {
  const registry = catalogue(operations, actions);
  if (registry.ok) return rows(registry);
  throw new Stopped(
    exit.misused,
    `the lists of operations and actions have ${String(registry.problems.length)} problems: \`pnpm check\` names them`,
  );
}

/** The commit that is released. A server may run without one, and a release may not. */
function commitIn({ BUILD: build = 'dev' }: Environment): string {
  if (build !== 'dev' && isBuild(build)) return build;
  throw new Stopped(exit.misused, 'BUILD must hold the hash of the commit that is released');
}

/** What was done to one of the lists, on one line. */
const told = (list: string, counts: Record<string, number>): string =>
  `${list}: ${Object.entries(counts)
    .map(([what, count]) => `${String(count)} ${what}`)
    .join(', ')}`;

/**
 * Runs one word of the command that a release runs after `migrate`, and gives its exit
 * code. `apply` makes the lists of the database equal to these; `check` names what differs.
 */
export function runRelease(
  words: string[],
  environment: Environment,
  output: Output,
  lists: Lists = { operations: productOperations, actions: productActions },
): Promise<number> {
  const known: Words = new Map([
    [
      'apply',
      async (given: Environment, { signal, limitMs }) => {
        const [release, wanted] = [commitIn(given), rowsOf(lists)];
        const url = addressIn(given, migrationAddress);
        const did = await applyRows(url, wanted, release, { signal, waitForRunMs: limitMs / 2 });
        return [told('actions', did.actions), told('operations', did.operations)];
      },
    ],
    [
      'check',
      async (given: Environment, { signal }) => {
        const wanted = rowsOf(lists);
        const found = await rowDifferences(addressIn(given, migrationAddress), wanted, { signal });
        if (found.length === 0) return ['no difference'];
        throw new Stopped(exit.differs, ...found.map(({ kind, name }) => `${kind}: ${name}`));
      },
    ],
  ]);
  return runWord('release', known, words, environment, output);
}
