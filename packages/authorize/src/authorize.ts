import type { Caller, Operation, Registry, Target } from '@rcm/catalogue';
import type { Answer } from '@rcm/contract-answers';
import { namedBy, subjectOf, type Named } from './plain.ts';

/** Who asks, as the database gave it for the token of the call. */
export interface Subject {
  firmId: string;
  firmState: string;
  everyPractice: boolean;
  practices: readonly string[];
  /** Every pair of a permission and its mark that a role in force gives. */
  permissions: readonly { name: string; mark: string }[];
}

export interface Call {
  registry: Registry;
  /** The entry that is about to run. */
  operation: Operation;
  caller: Caller;
  subject: Subject;
  /** What `operation.target(input)` named. */
  target: Target;
}

/** Why a call was refused: for the log and the audit event, never for the caller. */
export const reasons = Object.freeze([
  'unknown_operation',
  'caller',
  'firm_state',
  'permission',
  'scope',
  'freshness',
  'defect',
] as const);
export type Reason = (typeof reasons)[number];

export type Verdict = { allowed: true } | { allowed: false; answer: Answer; reason: Reason };

/**
 * What the caller is told for each reason. That an operation is for others, and that a
 * record is outside the scope, is told as if neither existed.
 */
const answerFor: Readonly<Record<Reason, Answer>> = {
  unknown_operation: 'not_found',
  caller: 'not_found',
  firm_state: 'firm_state',
  permission: 'refused',
  scope: 'not_found',
  freshness: 'reauthenticate',
  defect: 'refused',
};

/**
 * Whether this caller may run this operation on this target. It reads what it is given and
 * nothing else, and it never throws: a check that fails refuses.
 */
export function authorize(call: Call): Verdict {
  let reason: Reason | null;
  try {
    reason = refusalOf(call);
  } catch {
    reason = 'defect';
  }
  return Object.freeze(
    reason === null ? { allowed: true } : { allowed: false, answer: answerFor[reason], reason },
  );
}

/** The first test that fails, in this order, or null when none does. */
function refusalOf(call: Call): Reason | null {
  const { registry, operation, caller, subject: person, target: aim } = call;
  const subject = subjectOf(person);
  const target = namedBy(aim);

  // The very object: an entry that only looks like it can ask for less.
  if (registry.find(operation.name) !== operation) return 'unknown_operation';
  if (!operation.callers.includes(caller)) return 'caller';
  if (!isOneOf(operation.runsIn, subject.firmState)) return 'firm_state';

  const marks = marksFor(operation.permission, subject);
  if (marks.size === 0) return 'permission';
  if (!isCovered(target, marks, subject)) return 'scope';

  // Nothing can show yet that the caller has just signed in again.
  return operation.freshness === 'none' ? null : 'freshness';
}

const isOneOf = (list: readonly string[], value: string): boolean => list.includes(value);

/** The marks of every permission held that the operation asks for. */
function marksFor(permission: Operation['permission'], subject: Subject): ReadonlySet<string> {
  // By what the entry holds itself: a name that every object answers to is no field of it.
  const own = typeof permission === 'string' ? { anyOf: [permission] } : permission;
  if (Object.hasOwn(own, 'none')) return new Set(['firm']);
  if (!Object.hasOwn(own, 'anyOf') || !('anyOf' in own)) throw new Error('No permission.');
  const asked = own.anyOf;
  return new Set(
    subject.permissions.filter(({ name }) => isOneOf(asked, name)).map(({ mark }) => mark),
  );
}

/**
 * Whether one of the marks reaches everything the target names. A mark that is not named
 * here reaches nothing.
 */
function isCovered(target: Named, marks: ReadonlySet<string>, subject: Subject): boolean {
  if (!target.firm && target.practices.length === 0) return false;
  if (marks.has('firm')) return true;
  if (!marks.has('assigned') || target.firm) return false;
  const assigned = new Set(subject.practices);
  return subject.everyPractice || target.practices.every((practice) => assigned.has(practice));
}
