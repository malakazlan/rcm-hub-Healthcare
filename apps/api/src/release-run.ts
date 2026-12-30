import {
  access as productAccess,
  accessList,
  AccessRefused,
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds as productStepKinds,
  StepKindsRefused,
  type Access,
  type StepKindRow,
} from '@rcm/catalogue';
import { isBuild } from '@rcm/logger';
import { notices as productNotices, recipientRules, type NoticeCatalogue } from '@rcm/notices';
import {
  addressIn,
  applyRows,
  exit,
  migrationAddress,
  rowDifferences,
  runWord,
  Stopped,
  tables,
  type Environment,
  type Output,
  type ReleaseRows,
  type Words,
} from '@rcm/schema';
import { actions as productActions } from './actions.ts';
import { operations as productOperations } from './operations.ts';

/** What a release brings into the database. */
export interface Lists {
  operations: readonly unknown[];
  actions: readonly unknown[];
  stepKinds: readonly unknown[];
  /** The permissions and roles: a release never goes without them. */
  access: Access;
  /** The kinds of notice, of which the ready ones say whom they tell. */
  notices: NoticeCatalogue;
}

/** The rows of the lists, or no rows and only how many problems: a problem quotes its entry. */
function rowsOf(lists: Lists): Required<ReleaseRows> {
  const registry = catalogue(lists.operations, lists.actions);
  if (registry.ok) {
    return {
      ...rows(registry),
      stepKinds: kindRowsOf(lists.stepKinds),
      access: checkedAccess(lists.access),
      recipients: recipientRules(lists.notices),
    };
  }
  throw new Stopped(
    exit.misused,
    `the lists of operations and actions have ${String(registry.problems.length)} problems: \`pnpm check\` names them`,
  );
}

/** The same of the step kinds, each of which names a table that the product declares. */
function kindRowsOf(kinds: readonly unknown[]): StepKindRow[] {
  try {
    const names = tables.map(({ name }) => name);
    return stepKindRows(stepKindList(kinds, names));
  } catch (error) {
    if (!(error instanceof StepKindsRefused)) throw error;
    throw new Stopped(
      exit.misused,
      `the list of step kinds has ${String(error.problems.length)} problems: \`pnpm check\` names them`,
    );
  }
}

/** The same of the permissions and roles, which hold together only as a whole. */
function checkedAccess(given: Access): Access {
  try {
    return accessList(given);
  } catch (error) {
    if (!(error instanceof AccessRefused)) throw error;
    throw new Stopped(
      exit.misused,
      `the lists of permissions and roles have ${String(error.problems.length)} problems: \`pnpm check\` names them`,
    );
  }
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
  lists: Lists = {
    operations: productOperations,
    actions: productActions,
    stepKinds: productStepKinds,
    access: productAccess,
    notices: productNotices,
  },
): Promise<number> {
  const known: Words = new Map([
    [
      'apply',
      async (given: Environment, { signal, limitMs }) => {
        const [release, wanted] = [commitIn(given), rowsOf(lists)];
        const url = addressIn(given, migrationAddress);
        const did = await applyRows(url, wanted, release, { signal, waitForRunMs: limitMs / 2 });
        const { access, actions, operations, stepKinds, recipients } = did;
        return Object.entries({
          ...{ ...access, actions, operations, 'step kinds': stepKinds },
          ...(recipients !== undefined && { 'notice recipients': recipients }),
        }).map(([list, counts]) => told(list, counts));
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
