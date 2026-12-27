import assert from 'node:assert/strict';
import {
  catalogue,
  defineAction,
  defineOperation,
  type Action,
  type Operation,
  type Registry,
} from '@rcm/catalogue';
import * as z from 'zod';
import { RefusedWith, type HandlerContext } from '../index.ts';

// Invented operations on `sample.note`, as a module of the product would declare them.

/** What differs from one operation to the next. */
type Own =
  | 'name'
  | 'kind'
  | 'permission'
  | 'target'
  | 'idempotency'
  | 'input'
  | 'output'
  | 'audit'
  | 'handler';
/** Lists of their own for each entry: a registry freezes what it is given. */
const shared = (): Omit<Operation, Own> => ({
  context: 'sample',
  callers: ['session'],
  runsIn: ['active'],
  freshness: 'none',
  activity: true,
  proof: 'none',
  secondPerson: 'none',
  locks: [],
  tableUses: 'unbounded',
  access: [],
  ports: [],
  agentText: [],
  inverse: 'none',
  agent: 'never',
  limit: 'none',
});

export interface ReadInput {
  practice_id: string;
  note_id: string;
}
export interface AddInput {
  practice_id: string;
  body: string;
}

/** One note of a practice. A row that is not there, or not to be seen, is not found. */
export async function readNote(
  { practice_id, note_id }: ReadInput,
  { query }: HandlerContext,
): Promise<{ id: string; practice_id: string; body: string }> {
  const [row] = await query<{ id: string; practice_id: string; body: string }>(
    'SELECT id, practice_id, body FROM sample.note WHERE id = $1 AND practice_id = $2',
    [note_id, practice_id],
  );
  if (row === undefined) throw new RefusedWith('not_found');
  return row;
}

export const noteRead = defineOperation({
  ...shared(),
  name: 'sample.note_read',
  kind: 'read',
  permission: 'sample.note.read',
  target: ({ practice_id, note_id }) => ({
    practices: [practice_id],
    records: [{ type: 'note', id: note_id }],
  }),
  idempotency: 'none',
  input: z.strictObject({ practice_id: z.uuid(), note_id: z.uuid() }),
  // The row holds its practice too, which no caller is given.
  output: z.object({ id: z.uuid(), body: z.string() }),
  audit: { action: 'note.viewed' },
  handler: async (input, context: HandlerContext) => {
    const row = await readNote(input, context);
    await context.audit({
      practice: input.practice_id,
      record: { type: 'note', id: input.note_id },
    });
    return row;
  },
});

/** Writes one note and says its id. */
export async function addNote(
  { practice_id, body }: AddInput,
  { principal, query }: HandlerContext,
): Promise<{ id: string }> {
  const [row] = await query<{ id: string }>(
    `INSERT INTO sample.note (id, firm_id, practice_id, body)
     VALUES (pg_catalog.uuidv7(), $1, $2, $3) RETURNING id`,
    [principal.firmId, practice_id, body],
  );
  assert.ok(row);
  return { id: row.id };
}

export const noteAdd = defineOperation({
  ...shared(),
  name: 'sample.note_add',
  kind: 'change',
  permission: 'sample.note.add',
  target: ({ practice_id }) => ({ practices: [practice_id] }),
  idempotency: 'client_key',
  input: z.strictObject({ practice_id: z.uuid(), body: z.string() }),
  output: z.object({ id: z.uuid() }),
  audit: { action: 'note.added' },
  handler: async (input, context: HandlerContext) => {
    const row = await addNote(input, context);
    await context.audit({ practice: input.practice_id });
    context.made({ note: row.id, version: 1 });
    return row;
  },
});

/** The notes of a practice, which leaves no event. */
export const noteList = defineOperation({
  ...shared(),
  name: 'sample.note_list',
  kind: 'read',
  permission: 'sample.note.read',
  target: ({ practice_id }) => ({ practices: [practice_id] }),
  idempotency: 'none',
  input: z.strictObject({ practice_id: z.uuid() }),
  output: z.object({ ids: z.array(z.uuid()) }),
  audit: { none: 'public_status' },
  handler: async ({ practice_id }, { query }: HandlerContext) => {
    const rows = await query<{ id: string }>(
      'SELECT id FROM sample.note WHERE practice_id = $1 ORDER BY id',
      [practice_id],
    );
    return { ids: rows.map(({ id }) => id) };
  },
});

/** The actions of the operations above. */
export const sampleActions = [
  defineAction({ code: 'note.viewed', class: 'view', detailKeys: [] }),
  defineAction({ code: 'note.added', class: 'change', detailKeys: ['replay'] }),
];

export function registryWith(actions: readonly Action[], ...entries: unknown[]): Registry {
  const registry = catalogue(entries, actions);
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  return registry;
}

/** A sample with any of its fields changed. */
type Sample = Pick<Operation, 'audit'> & Partial<Record<keyof Operation, unknown>>;
/** The registry of these samples, changed or not, with the actions that they name. */
export const registryOf = (...entries: Sample[]): Registry =>
  registryWith(
    sampleActions.filter(({ code }) =>
      entries.some(({ audit }) => 'action' in audit && audit.action === code),
    ),
    ...entries,
  );
