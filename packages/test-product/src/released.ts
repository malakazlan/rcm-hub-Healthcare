import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, type ScopeMark } from '@rcm/catalogue';
import { notices, recipientRules } from '@rcm/notices';
import type { Server } from '@rcm/test-db';
import { bringRows, productDatabase } from './index.ts';

// What a mark reaches is written here from the legend of the requirements (P2, "Matrix of
// roles against permissions"), for the suites that hold `authorize` and the database to it.
// It is never taken from either of them: a suite that asks what it tests proves nothing.

/**
 * How far each mark reaches today. Most reach nothing yet: what they are held for is not
 * built. The slice that builds it changes its line here, and the suites follow.
 */
export const reachOf: Readonly<Record<ScopeMark, 'everything' | 'assigned practices' | 'nothing'>> =
  {
    // Whatever practice is named. Whose it is, is no matter of the mark: the policy or the
    // function of each row compares the firm of the row with `platform.scope_firm()`.
    firm: 'everything',
    assigned: 'assigned practices',
    // One's own account and work: with the targets of one's own records (17c).
    own: 'nothing',
    // With the teams.
    team: 'nothing',
    // With the kinds of the approval queue that a client account manager sees (FR-P2-119).
    assigned_listed_kinds: 'nothing',
    // With the grants for an emergency (module 21 or 23).
    emergency_grant: 'nothing',
    // Of the other sides, each with the opener of its own people.
    platform: 'nothing',
    support_grant: 'nothing',
    manager_preset: 'nothing',
  };

/** The practices that a person is assigned to. */
export type Assigned = 'every' | readonly string[];
/** What is asked for: some practices, or the firm itself. */
export type Place = readonly string[] | 'firm';

/** Whether someone who holds a permission with these marks reaches a place with it. */
export const isReached = (marks: readonly ScopeMark[], assigned: Assigned, place: Place): boolean =>
  marks.some((mark) => {
    const reach = reachOf[mark];
    if (reach !== 'assigned practices') return reach === 'everything';
    if (place === 'firm') return false;
    return assigned === 'every' || place.every((practice) => assigned.includes(practice));
  });

export interface Person {
  account: string;
  /** Of a session that has just begun. */
  token: string;
}

export interface Released {
  database: string;
  /** A firm with a practice for each state, in that order. */
  firm: (...states: string[]) => { id: string; practices: string[] };
  /** Someone of the staff of a firm, with these roles of the released lists. */
  person: (firm: string, roles: readonly string[], practices: Assigned) => Person;
}

/**
 * A database as a deployment and a release leave it, with the permissions, the roles and the
 * recipients of notices of this build. Its firms and people are written by the superuser, who is above the walls: whoever
 * reads goes through the opener, with a token.
 */
export async function releasedDatabase(server: Server): Promise<Released> {
  const database = await productDatabase(server);
  await bringRows(server, database, {
    ...{ operations: [], actions: [], access },
    recipients: recipientRules(notices),
  });
  return {
    database,
    firm: (...states) => {
      const id = randomUUID();
      const practices = states.map((state) => ({ id: randomUUID(), state }));
      server.sql(
        database,
        [
          `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
           VALUES ('${id}', 'active', false, 'America/New_York');`,
          ...practices.map(
            (practice) => `INSERT INTO identity.practice (id, firm_id, state)
           VALUES ('${practice.id}', '${id}', '${practice.state}');`,
          ),
        ].join('\n'),
      );
      return { id, practices: practices.map((practice) => practice.id) };
    },
    person: (firm, roles, practices) => {
      const account = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const assignments =
        practices === 'every' ? ['true, NULL'] : practices.map((id) => `false, '${id}'`);
      server.sql(
        database,
        [
          `INSERT INTO identity.account (id, firm_id, kind, state)
           VALUES ('${account}', '${firm}', 'firm_user', 'active');`,
          ...roles.map(
            (role) => `INSERT INTO identity.role_grant
             (firm_id, account_id, account_kind, role_code, role_side, state)
           VALUES ('${firm}', '${account}', 'firm_user', '${role}', 'firm', 'in_force');`,
          ),
          ...assignments.map(
            (assignment) => `INSERT INTO identity.practice_assignment
             (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firm}', '${account}', ${assignment}, 'in_force');`,
          ),
          `INSERT INTO identity.session
             (firm_id, account_id, identifier_hash, started_at, last_activity_at,
              last_authenticated_at, state)
           VALUES ('${firm}', '${account}',
                   decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
                   clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');`,
        ].join('\n'),
      );
      return { account, token };
    },
  };
}
