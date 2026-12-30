import assert from 'node:assert/strict';
import type { Lease, StepDatabase } from '@rcm/data';
import type { Halves } from '../index.ts';
import { kindsOfSteps, type KindOfStep } from './stages.ts';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
  script: (database: string, role: string, text: string) => string;
}

export interface TestHalves extends Halves {
  /** Ends the lease of the step, as time does. A step that is taken again has lost its own. */
  endLease: () => void;
  extensions: number;
}

/**
 * Stands in for the feeder until a transaction of a step can end with its lease kept. The first
 * half runs in a step of its own that is added to the job of the file, and the second in the
 * step that the upload queued: two leases, of one job and one subject, and so of one scope.
 * The first is told that it runs in the second, so that two runs of a file are of one step.
 */
export function halvesOf(
  server: Server,
  database: string,
  jobs: StepDatabase,
  file: string,
  kind: KindOfStep = 'file.check',
): TestHalves {
  const { runtime, subject } = kindsOfSteps[kind];
  const [step, firm, job] = server
    .sql(
      database,
      `SELECT id, firm_id, job_id FROM queue.step
        WHERE subject_id = '${file}' AND state = 'ready' ORDER BY id LIMIT 1`,
    )
    .split('|');
  assert.ok(step && firm && job, 'the file has no step that is due');
  server.sql(
    database,
    `UPDATE queue.step SET due_at = clock_timestamp(), lease_until = NULL, lease_hash = NULL
      WHERE id = '${step}';
     SELECT queue.step_add('${firm}', '${job}', '${kind}', '${subject}', '${file}',
                           clock_timestamp(), 5::smallint)`,
  );
  const taken = server
    .script(
      database,
      'rcm_queue',
      `SELECT t.id || ' ' || encode(t.token, 'hex')
         FROM queue.take('reading', '${runtime}', '{${kind}}', 100, 1000) AS t WHERE t.job = '${job}';`,
    )
    .split('\n')
    .map((row): Lease => {
      const [id = '', token = ''] = row.split(' ');
      return { step: id, token: Buffer.from(token, 'hex') };
    });
  const own = taken.find((lease) => lease.step === step);
  const added = taken.find((lease) => lease.step !== step);
  assert.ok(own && added && taken.length === 2, 'the two steps were not taken');

  const halves: TestHalves = {
    extensions: 0,
    begin: async (work) => {
      const answer = await jobs.inStep(added.step, added.token, async (tx) => ({
        value: await work({ ...tx, principal: { ...tx.principal, stepId: own.step } }),
        end: 'finish',
      }));
      return 'value' in answer ? { answer: 'begun', value: answer.value } : answer;
    },
    extend: async () => {
      halves.extensions += 1;
      const [answered] = await jobs.extendLeases([own]);
      // Held is the lease of a step whose own transaction runs.
      return answered?.answer === 'extended' || answered?.answer === 'held' ? 'extended' : 'ended';
    },
    store: (act, work, whenUsedUp) => jobs.actStep(own.step, own.token, act, work, whenUsedUp),
    endLease: () => {
      server.sql(
        database,
        `UPDATE queue.step SET lease_until = NULL, lease_hash = NULL WHERE id = '${own.step}'`,
      );
    },
  };
  return halves;
}
