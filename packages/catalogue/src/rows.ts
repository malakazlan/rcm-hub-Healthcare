import type { Action } from './actions.ts';
import { isMade, type Registry } from './catalogue.ts';
import type { Operation } from './operation.ts';
import { isMadeList, type StepKind } from './step-kinds.ts';

/** What the database holds of the catalogue: plain data, each list in the order of its names. */
export interface Rows {
  operations: {
    name: string;
    /** The codes of which a caller needs one, in the order written; none when it asks for none. */
    permissions: string[];
    /** No operation is a tool of the agent yet. */
    agentToolKind: null;
    /** What it asks for besides a permission, in the words of the catalogue. */
    proof: Operation['proof'];
    secondPerson: Operation['secondPerson'];
  }[];
  actions: { code: string; class: Action['class']; detailKeys: string[]; retired: boolean }[];
}

/** What the database holds of a step kind. */
export interface StepKindRow extends Omit<StepKind, 'owner'> {
  ownerTable: string;
  ownerKey: string;
}

function permissionsOf({ permission }: Operation): string[] {
  if (typeof permission === 'string') return [permission];
  return 'anyOf' in permission ? [...permission.anyOf] : [];
}

/** The values under their names, in the order of the code units: the same on every computer. */
const inOrder = <Value>(held: Readonly<Record<string, Value>>): Value[] =>
  Object.entries(held)
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([, value]) => value);

/** The rows that the database must hold for this catalogue. Throws for one made by hand. */
export function rows(catalogue: Registry): Rows {
  if (!isMade(catalogue)) {
    throw new TypeError('There are rows only of a registry that `catalogue` made.');
  }
  return {
    operations: inOrder(catalogue.operations).map((operation) => ({
      name: operation.name,
      permissions: permissionsOf(operation),
      agentToolKind: null,
      proof: operation.proof,
      secondPerson: operation.secondPerson,
    })),
    actions: inOrder(catalogue.actions).map((action) => ({
      code: action.code,
      class: action.class,
      detailKeys: [...action.detailKeys],
      retired: action.retired === true,
    })),
  };
}

/** The rows for a list of step kinds, in the order of their codes. Throws for one made by hand. */
export function stepKindRows(list: readonly StepKind[]): StepKindRow[] {
  if (!isMadeList(list)) {
    throw new TypeError('There are rows only of a list that `stepKindList` made.');
  }
  return inOrder(Object.fromEntries(list.map((kind) => [kind.code, kind]))).map(
    ({ owner, ...kind }) => ({ ...kind, ownerTable: owner.table, ownerKey: owner.key }),
  );
}
