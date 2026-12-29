import { randomUUID } from 'node:crypto';
import { defineAction, defineOperation, type Operation, type StepKind } from '@rcm/catalogue';
import type { HandlerContext } from '@rcm/dispatcher';
import * as z from 'zod';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
}

export const words = ['job_interactive', 'job_normal', 'job_bulk'] as const;
type Word = (typeof words)[number];
const kindOf = (role: Word, code: string, runtime: StepKind['runtime'] = 'none'): StepKind => ({
  code,
  of: 'firm',
  class: role === 'job_interactive' ? 'interactive' : role === 'job_bulk' ? 'bulk' : 'normal',
  runtime,
  role,
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  owner: { table: 'sample.run', key: 'step_id' },
});
/** One kind for each word, and one that needs a child program. */
export const kinds = {
  job_interactive: kindOf('job_interactive', 'sample.quick'),
  job_normal: kindOf('job_normal', 'sample.normal'),
  job_bulk: kindOf('job_bulk', 'sample.bulk'),
  child: kindOf('job_normal', 'sample.child', 'node'),
} as const;

/** How many steps run in this process now, at the time a handler looks. */
let running = 0;
const input = z.strictObject({
  subject: z.strictObject({ kind: z.literal('practice'), id: z.uuid() }),
});
type Given = z.infer<typeof input>;

/** Lasts as long as the table says, and leaves a row of who ran it and beside how many. */
export const stepRun = defineOperation({
  context: 'sample',
  name: 'sample.step_run',
  kind: 'change',
  permission: 'sample.step.run',
  callers: ['job'],
  runsIn: ['active'],
  freshness: 'none',
  activity: true,
  locks: [],
  tableUses: 'unbounded',
  access: [],
  ports: [],
  agentText: [],
  inverse: 'none',
  agent: 'never',
  limit: 'none',
  proof: 'none',
  secondPerson: 'none',
  target: ({ subject }: Given) => ({ practices: [subject.id] }),
  idempotency: 'step_key',
  input,
  output: z.object({}),
  audit: { action: 'step.ran' },
  handler: async ({ subject }: Given, { principal, step, query, audit }: HandlerContext) => {
    running += 1;
    const beside = running;
    try {
      const [pace] = await query<{ seconds: number }>('SELECT seconds FROM sample.pace');
      // In parts: a statement may not last as long as a transaction.
      for (let left = pace?.seconds ?? 0; left > 0; left -= 20) {
        await query('SELECT pg_catalog.pg_sleep($1)', [Math.min(left, 20)]);
      }
      await query(
        `INSERT INTO sample.run (step_id, firm_id, practice_id, login, beside)
         VALUES ($1, $2, $3, session_user, $4)`,
        [step?.stepId, principal.firmId, subject.id, beside],
      );
      await audit({ practice: subject.id });
      return {};
    } finally {
      running -= 1;
    }
  },
} satisfies Operation<Given, object, HandlerContext>);
export const stepRan = defineAction({ code: 'step.ran', class: 'change', detailKeys: [] });

/** What the sample needs, and one firm of one practice with a person who starts its jobs. */
export const firm = { id: randomUUID(), practice: randomUUID(), person: randomUUID() };
export const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firm.id}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state) VALUES ('${firm.practice}', '${firm.id}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${firm.person}', '${firm.id}', 'firm_user', 'active');
INSERT INTO identity.permission_key (name, permission_group) VALUES ('sample.step.run', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('sample.step.run', 'invented', 'work', 'C3', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('sample_worker', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('sample_worker', 'sample worker', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role AS r, identity.permission AS p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${firm.id}', '${firm.person}', 'firm_user', 'sample_worker', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${firm.id}', '${firm.person}', false, '${firm.practice}', 'in_force');
CREATE SCHEMA sample;
CREATE TABLE sample.pace (seconds double precision NOT NULL);
INSERT INTO sample.pace VALUES (0);
CREATE TABLE sample.run (
  step_id uuid PRIMARY KEY, firm_id uuid NOT NULL, practice_id uuid NOT NULL,
  login text NOT NULL, beside integer NOT NULL
);
ALTER TABLE sample.run ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample.run FORCE ROW LEVEL SECURITY;
${words
  .map(
    (word) => `
GRANT USAGE ON SCHEMA sample TO rcm_${word};
GRANT SELECT ON sample.pace TO rcm_${word};
GRANT INSERT ON sample.run TO rcm_${word};
CREATE POLICY rcm_${word}_all ON sample.run TO rcm_${word}
  USING ((SELECT platform.scope_kind()) = 'job' AND firm_id = (SELECT platform.scope_firm())
         AND practice_id = ANY ((SELECT platform.scope_practices())::uuid[]));`,
  )
  .join('')}`;

/** A job of the person with so many steps of a kind, which wait and are due. */
export function queued(
  server: Server,
  database: string,
  { code, class: of, runtime }: StepKind,
  count = 1,
): { job: string; steps: string[] } {
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm.id}', '${firm.person}', 'sample.step_run', false, 1, true, 'queued') RETURNING id`,
  );
  server.sql(
    database,
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
     VALUES ('${firm.id}', '${job}', '${firm.practice}')`,
  );
  const steps = server.sql(
    database,
    `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     SELECT '${firm.id}', '${job}', '${of}', '${runtime}', '${code}', 'practice', '${firm.practice}',
            sha256(uuid_send(gen_random_uuid())), 5, now(), 0, 0, 5, 3, 'ready'
       FROM generate_series(1, ${String(count)}) RETURNING id`,
  );
  return { job, steps: steps.split('\n') };
}
