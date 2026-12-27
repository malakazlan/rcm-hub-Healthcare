import assert from 'node:assert/strict';
import * as z from 'zod';
import { catalogue, defineAction, defineOperation } from '../index.ts';

const none = {
  proof: 'none',
  secondPerson: 'none',
  tableUses: 'unbounded',
  inverse: 'none',
  agent: 'never',
  limit: 'none',
} as const;

export const noteRead = defineOperation({
  name: 'sample.note_read',
  context: 'sample',
  kind: 'read',
  permission: 'sample.note.read',
  callers: ['session', 'support'],
  runsIn: ['active', 'leaving'],
  target: ({ practice_id }) => ({ practices: [practice_id] }),
  idempotency: 'none',
  input: z.strictObject({ practice_id: z.string(), note_id: z.string() }),
  output: z.object({ text: z.string() }),
  audit: { action: 'sample.note_viewed' },
  freshness: 'none',
  activity: true,
  ...none,
  locks: [],
  access: [],
  ports: [],
  agentText: [],
  handler: ({ note_id }) => Promise.resolve({ text: note_id }),
});

export const noteAdd = defineOperation({
  name: 'sample.note_add',
  context: 'sample',
  kind: 'change',
  permission: { anyOf: ['sample.note.add', 'sample.note.manage'] },
  callers: ['session'],
  runsIn: ['setup', 'active'],
  target: ({ practice_id }) => ({ practices: [practice_id] }),
  idempotency: 'client_key',
  input: z.strictObject({ practice_id: z.string(), text: z.string() }),
  output: z.object({ note_id: z.string() }),
  audit: { action: 'sample.note_added' },
  freshness: 'none',
  activity: true,
  ...none,
  locks: [],
  access: [],
  ports: [],
  agentText: [],
  handler: ({ text }) => Promise.resolve({ note_id: text }),
});

export const noteSweep = defineOperation({
  name: 'sample.note_sweep',
  context: 'sample',
  kind: 'system',
  permission: 'sample.note.sweep',
  callers: ['job'],
  runsIn: ['active'],
  target: () => ({ firm: true }),
  idempotency: 'step_key',
  input: z.strictObject({}),
  output: z.object({ removed: z.int() }),
  audit: { action: 'sample.notes_swept' },
  freshness: 'none',
  activity: false,
  ...none,
  locks: [],
  access: [],
  ports: [],
  agentText: [],
  handler: () => Promise.resolve({ removed: 0 }),
});

/**
 * The actions of the entries above, and one with the longest code there is. Each may be
 * written by a function, so that a test of an entry can leave out who names it.
 */
export const sampleActions = (
  [
    ['sample.note_viewed', 'view', []],
    ['sample.note_added', 'change', ['replay']],
    ['sample.notes_swept', 'change', []],
    [`a${'b'.repeat(62)}`, 'change', ['replay']],
  ] as const
).map(([code, kind, detailKeys]) =>
  defineAction({ code, class: kind, detailKeys, writtenBy: 'function' }),
);

/** The problems of these two lists. A catalogue with a problem gives no registry. */
export function problemsIn(entries: unknown, actions: unknown): string[] {
  const result = catalogue(entries as unknown[], actions as unknown[]);
  if (result.ok) return [];
  assert.deepEqual(Object.keys(result), ['ok', 'problems']);
  assert.ok(result.problems.length > 0);
  for (const problem of result.problems) {
    assert.match(problem, /^.{1,300}$/, 'a problem is one line of at most 300 characters');
  }
  return result.problems;
}

/** The problems of these entries, beside actions that are right. */
export const problemsOf = (...entries: unknown[]): string[] => problemsIn(entries, sampleActions);

/**
 * What is wrong with `sample.note_add` after a change, beside an entry that is right.
 * Every problem begins with the name of the entry that has it.
 */
export function wrongWith(change: object): string[] {
  const start = 'sample.note_add: ';
  return problemsOf(noteRead, { ...noteAdd, ...change }).map((problem) => {
    assert.ok(problem.startsWith(start), problem);
    return problem.slice(start.length);
  });
}
