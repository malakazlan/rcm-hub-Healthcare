import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { defineOperation, type Operation } from '@rcm/catalogue';
import * as z from 'zod';
import type { HandlerContext } from '../index.ts';
import { noteList, noteRead } from './samples.ts';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
}

/**
 * No login may execute the functions of a step yet. A test database gives them to the role of
 * its tests, here and nowhere else, until the logins of the jobs come with rights of their own.
 */
export const stepFixture = `
GRANT EXECUTE ON FUNCTION platform.scope_begin_step, queue.extend, queue.step_finish,
  queue.step_retry, queue.step_fail, queue.job_stop TO rcm_application;
-- The policies of the logins of the jobs come with the modules that add operations for jobs. Until
-- then the role of these tests has one of its own for the one table that the samples of a job
-- touch, and its other policy serves people alone, as those of the product do.
ALTER POLICY rcm_application_all ON sample.note
  USING ((SELECT platform.scope_kind()) = 'staff'
         AND firm_id = (SELECT platform.scope_firm())
         AND ((SELECT platform.scope_all())
              OR practice_id = ANY ((SELECT platform.scope_practices())::uuid[])));
CREATE POLICY of_a_job ON sample.note TO rcm_application
  USING ((SELECT platform.scope_kind()) = 'job'
         AND firm_id = (SELECT platform.scope_firm())
         AND ((SELECT platform.scope_all())
              OR practice_id = ANY ((SELECT platform.scope_practices())::uuid[])));
-- A lock that is waited for a moment and not for the time of the login.
CREATE FUNCTION sample.lock_soon(note uuid) RETURNS void LANGUAGE plpgsql SET lock_timeout = '50ms'
AS $$ BEGIN PERFORM FROM sample.note WHERE id = lock_soon.note FOR UPDATE; END $$;
-- One that is waited for without ever looking for a deadlock: the other party finds it.
CREATE FUNCTION sample.lock_for_ever(note uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET deadlock_timeout = '1h' SET lock_timeout = 0
AS $$ BEGIN PERFORM FROM sample.note WHERE id = lock_for_ever.note FOR UPDATE; END $$;
CREATE FUNCTION sample.conflict() RETURNS void LANGUAGE plpgsql
AS $$ BEGIN RAISE EXCEPTION 'of the work' USING ERRCODE = 'serialization_failure'; END $$;`;

/** The kind of every step here. A release takes away what it does not name, so it comes after. */
export const stepKind = `
INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                             purpose_from, owner_table, owner_key, release)
VALUES ('sample.kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'job', 'sample.note', 'id', 'a1b2c3d');`;

/** A firm of its own for a test, with two practices and one person who starts its jobs. */
export interface Firm {
  firm: string;
  /** The practice its person is assigned to, unless to all. */
  practice: string;
  /** A practice that no job of these tests names. */
  other: string;
  person: string;
}
export function newFirm(
  server: Server,
  database: string,
  { state = 'active', hasRole = true } = {},
): Firm {
  const made = {
    firm: randomUUID(),
    practice: randomUUID(),
    other: randomUUID(),
    person: randomUUID(),
  };
  const { firm, practice, other, person } = made;
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration) VALUES ('${firm}', '${state}', false);
     INSERT INTO identity.practice (id, firm_id, state)
     VALUES ('${practice}', '${firm}', 'active'), ('${other}', '${firm}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firm}', '${person}', false, '${practice}', 'in_force');
     ${
       hasRole
         ? `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
            VALUES ('${firm}', '${person}', 'firm_user', 'note_keeper', 'firm', 'in_force');`
         : ''
     }`,
  );
  return made;
}

/** A step that was taken, with the job it is of. */
export interface Taken {
  step: string;
  job: string;
  token: Buffer;
}
export interface Wanted {
  purpose?: string;
  /** What the step works on. The practice of the job when it is left out. */
  subject?: { kind: string; id: string };
  /** How many steps the job has. The first is given back. */
  count?: number;
  failures?: number;
}

/** A job of the person for its practice, with its steps, all of them taken. */
export function leased(
  server: Server,
  database: string,
  { firm, practice, person }: Firm,
  {
    purpose = 'sample.note_run',
    subject = { kind: 'practice', id: practice },
    count = 1,
    failures = 0,
  }: Wanted = {},
): Taken {
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm}', '${person}', '${purpose}', false, 1, true, 'queued') RETURNING id`,
  );
  server.sql(
    database,
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firm}', '${job}', '${practice}');
     INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     SELECT '${firm}', '${job}', 'normal', 'none', 'sample.kind', '${subject.kind}', '${subject.id}',
            sha256(uuid_send(gen_random_uuid())), 5, now(), 0, ${String(failures)}, 5, 3, 'ready'
       FROM generate_series(1, ${String(count)})`,
  );
  return taken(server, database, job);
}

/** Takes what waits of a job, and gives back the lease of the first step of it. */
export function taken(server: Server, database: string, job: string): Taken {
  const row = server.sql(
    database,
    `SELECT t.id || ' ' || encode(t.token, 'hex')
       FROM queue.take('normal', 'none', '{sample.kind}', 100, 1000) AS t
      WHERE t.job = '${job}' ORDER BY t.id LIMIT 1`,
  );
  const [step, token] = row.split(' ');
  assert.ok(step && token, 'the step was not taken');
  return { step, job, token: Buffer.from(token, 'hex') };
}

/** Every form in which a token could be written down. */
export const formsOf = (token: Buffer): string[] => [
  token.toString('hex'),
  token.toString('base64'),
  token.toString('base64url'),
  token.toString('latin1'),
  createHash('sha256').update(token).digest('hex'),
  // As a buffer is printed, and as it is written in JSON.
  token
    .toString('hex')
    .replaceAll(/(..)(?=.)/g, '$1 ')
    .slice(0, 60),
  token.toJSON().data.join(','),
];

/** All that a step gives its operation. */
export interface StepInput {
  subject: { kind: 'practice'; id: string };
}
/** A schema of its own for each entry: a registry holds what it is given. */
export const stepInput = () =>
  z.strictObject({ subject: z.strictObject({ kind: z.literal('practice'), id: z.uuid() }) });
const target = ({ subject }: StepInput): { practices: string[] } => ({ practices: [subject.id] });

/** Adds a note to the practice that the step is of. */
export async function runNote(
  { subject }: StepInput,
  { principal, query }: HandlerContext,
  body = 'a note of a step',
): Promise<{ id: string }> {
  const [row] = await query<{ id: string }>(
    `INSERT INTO sample.note (id, firm_id, practice_id, body)
     VALUES (pg_catalog.uuidv7(), $1, $2, $3) RETURNING id`,
    [principal.firmId, subject.id, body],
  );
  assert.ok(row);
  return { id: row.id };
}

/** A change that only a job runs. */
export const noteRun = defineOperation({
  ...noteRead,
  name: 'sample.note_run',
  kind: 'change',
  permission: 'sample.note.add',
  callers: ['job'],
  target,
  idempotency: 'step_key',
  input: stepInput(),
  output: z.object({ id: z.uuid() }),
  audit: { action: 'note.ran' },
  handler: async (given: StepInput, context: HandlerContext) => {
    const row = await runNote(given, context);
    await context.audit({ practice: given.subject.id });
    return row;
  },
} satisfies Operation<StepInput, { id: string }, HandlerContext>);

/** A read that leaves no event. */
export const noteCount = defineOperation({
  ...noteList,
  name: 'sample.note_run',
  callers: ['job'],
  target,
  input: stepInput(),
  output: z.object({ count: z.int() }),
  handler: async ({ subject }: StepInput, { query }: HandlerContext) => {
    const rows = await query('SELECT id FROM sample.note WHERE practice_id = $1', [subject.id]);
    return { count: rows.length };
  },
} satisfies Operation<StepInput, { count: number }, HandlerContext>);
