import assert from 'node:assert/strict';
import { catalogue, defineOperation, type Operation, type Registry } from '@rcm/catalogue';
import * as z from 'zod';
import type { Call, Subject } from '../index.ts';

/** An invented operation that every caller below may run. */
export const noteRead = defineOperation({
  name: 'sample.note_read',
  context: 'sample',
  kind: 'read',
  permission: 'sample.note.read',
  callers: ['session'],
  runsIn: ['active'],
  target: ({ practice_id }) => ({ practices: [practice_id] }),
  idempotency: 'none',
  input: z.strictObject({ practice_id: z.string() }),
  output: z.object({ text: z.string() }),
  audit: { action: 'sample.note_viewed' },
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
  handler: ({ practice_id }) => Promise.resolve({ text: practice_id }),
});

/** The one operation of a catalogue: `noteRead` with these fields changed. */
export function registered(change: Partial<Operation>): {
  registry: Registry;
  operation: Operation;
} {
  const registry = catalogue([{ ...noteRead, ...change }]);
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  const operation = registry.find(change.name ?? noteRead.name);
  assert.ok(operation);
  return { registry, operation };
}

/**
 * The same without the checks of the catalogue, which lets no entry in yet that names the
 * caller `agent`.
 */
export function unchecked(change: Partial<Operation>): {
  registry: Registry;
  operation: Operation;
} {
  const operation: Operation = { ...registered({}).operation, ...change };
  const operations = { [operation.name]: operation };
  return { registry: { ok: true, operations, find: (name) => operations[name] }, operation };
}

/** An invented person with the permission of `noteRead` on two practices. */
export const subject: Subject = {
  firmId: 'firm-1',
  firmState: 'active',
  everyPractice: false,
  practices: ['practice-1', 'practice-2'],
  permissions: [{ name: 'sample.note.read', mark: 'assigned' }],
};

/** A call that is allowed. */
export const good: Call = {
  ...registered({}),
  caller: 'session',
  subject,
  target: { practices: ['practice-1'] },
};
