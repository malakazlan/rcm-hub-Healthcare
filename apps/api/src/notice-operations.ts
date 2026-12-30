import { defineOperation, type Operation } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { listNotices, openNotice, unopenedNotices } from '@rcm/notice-store';
import { listedWords, notices } from '@rcm/notices';
import * as z from 'zod';

/** What is the same for each. Lists of their own: a registry freezes what it is given. */
const shared = () =>
  ({
    context: 'notice',
    permission: { none: 'own_notices' },
    callers: ['session'],
    // In every state of a firm that is open: what somebody was told is theirs to read.
    runsIn: ['setup', 'active', 'suspended_contract', 'suspended_security', 'leaving'],
    // A notice is of a reader. Of which practice it is, the database asks of each.
    target: () => ({ firm: true }),
    freshness: 'none',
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
  }) satisfies Partial<Operation>;

/**
 * A page asks these again every few seconds, with nobody there: none of it is activity, or a
 * tab that was left open would keep its session alive (FR-P5-027).
 */
const polled = () =>
  ({
    ...shared(),
    kind: 'read',
    activity: false,
    idempotency: 'none',
    audit: { none: 'own_notices_read' },
  }) satisfies Partial<Operation>;

/** One that is not the reader's to go on from is a mistake of the caller, whosever it is. */
function refusedAs(error: unknown): never {
  const isWrongPlace = error instanceof DatabaseError && error.constraint === 'notice_before';
  throw isWrongPlace ? new RefusedWith('invalid_input') : error;
}

/** What a person does with the notices that were told to them (P5): of nobody else's. */
export const noticeOperations = (): readonly unknown[] => [
  defineOperation({
    ...polled(),
    name: 'notice.list_own',
    input: z.strictObject({
      /** The last notice of the page before. */
      before: z.uuid().optional(),
      page: z.int().min(1).max(50).default(20),
    }),
    output: z.object({
      notices: z.array(
        z.object({
          id: z.uuid(),
          kind: z.string(),
          title: z.string(),
          line: z.string(),
          raised_at: z.iso.datetime(),
          opened_at: z.iso.datetime().nullable(),
        }),
      ),
    }),
    handler: async (input, { query }: HandlerContext) => {
      const rows = await listNotices({ query }, input).catch(refusedAs);
      return {
        notices: rows.map(({ id, kind, count, date, raisedAt, openedAt }) => ({
          ...{ id, kind, ...listedWords(notices, kind, { count, date }) },
          raised_at: raisedAt.toISOString(),
          opened_at: openedAt?.toISOString() ?? null,
        })),
      };
    },
  }),
  defineOperation({
    ...polled(),
    name: 'notice.count_own',
    input: z.strictObject({}),
    output: z.object({ unopened: z.int() }),
    handler: async (_input, { query }: HandlerContext) => ({
      unopened: await unopenedNotices({ query }),
    }),
  }),
  defineOperation({
    ...shared(),
    name: 'notice.open_own',
    kind: 'change',
    activity: true,
    idempotency: 'client_key',
    // In small letters, as the database gives it: what the call made is told by it.
    input: z.strictObject({ delivery: z.uuid().toLowerCase() }),
    output: z.object({ delivery: z.uuid() }),
    audit: { none: 'own_notice_opened' },
    handler: async ({ delivery }, { made, query }: HandlerContext) => {
      // One of somebody else and none are one answer.
      if (!(await openNotice({ query }, delivery))) throw new RefusedWith('not_found');
      made({ delivery });
      return { delivery };
    },
  }),
];
