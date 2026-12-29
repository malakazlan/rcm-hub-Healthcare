import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseError, type Database, type Transaction } from '@rcm/data';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
export const firmA = uuid('0a');
export const firmB = uuid('0b');
/** Two practices of the first firm and one of the second. */
export const a1 = uuid('a1');
export const a2 = uuid('a2');
export const b1 = uuid('b1');
export const nowhere = uuid('ff');

export const people = {
  /** Works for every practice of the first firm. */
  admin: { account: uuid('c1'), firm: firmA, practice: null },
  /** Works for one practice of it. */
  staff: { account: uuid('c2'), firm: firmA, practice: a1 },
  elsewhere: { account: uuid('d1'), firm: firmB, practice: null },
} as const;
export type Person = keyof typeof people;

/** A session token, invented here from a name. */
export const tokenOf = (who: Person): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (who: Person): string => createHash('sha256').update(tokenOf(who)).digest('hex');

const list = (row: (who: Person, person: (typeof people)[Person]) => string): string =>
  (Object.entries(people) as [Person, (typeof people)[Person]][])
    .map(([who, person]) => row(who, person))
    .join(', ');

/** Two firms, their practices, people and sessions, for an empty database of the product. */
export const firmsSql = `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state)
     VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state)
     VALUES ${list((_, { account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`)};
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ${list(
       (_, { account, firm, practice }) =>
         `('${firm}', '${account}', ${practice === null ? 'true, NULL' : `false, '${practice}'`}, 'in_force')`,
     )};
     INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ${list(
       (who, { account, firm }) =>
         `('${firm}', '${account}', decode('${hashOf(who)}', 'hex'),
           clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
     )};`;

/** Runs work under the scope of a person, who has to open one. */
export const insideOf =
  (db: Database) =>
  async <T>(who: Person, work: (tx: Transaction) => Promise<T>): Promise<T> => {
    const answer = await db.inScope(tokenOf(who), work);
    assert.ok(answer.opened, `${who} did not open`);
    return answer.value;
  };

/** The code and the constraint an error of the database names, or `taken`. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'taken';
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    return [error.code, error.constraint].filter((part) => part !== null).join(' ');
  }
}
