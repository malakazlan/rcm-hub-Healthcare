import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase, type Lease } from '@rcm/data';
import type { Dispatcher } from '@rcm/dispatcher';
import {
  checkFile,
  fileCheckLimits,
  surveyLimits,
  type CheckPorts,
  type Halves,
  type UploadPorts,
} from '@rcm/file-service';
import { plainSandbox, type Child } from '@rcm/sandbox';
import { tables } from '@rcm/schema';
import { a1, tokenOf } from './samples.ts';

interface Bringing {
  server: {
    sql: (database: string, text: string) => string;
    script: (database: string, role: string, text: string) => string;
  };
  /** The database. */
  name: string;
  pooler: { url: (database: string, role: string) => string };
  pageDrawChild: Child;
  dispatch: Dispatcher['dispatch'];
  ports: UploadPorts;
  sandboxRoot: string;
  bytes: Uint8Array;
}

const worker = join(import.meta.dirname, '../../../../workers/file-check/src/main.ts');
const jobLogin = 'rcm_job_normal';
/** The plain shape counts every process of the user, the ones outside a run too. */
const processes = 4096;

/** Brings a file as a person does and checks it as a runner does: the one part that it became. */
export async function checked(bringing: Bringing): Promise<string> {
  const { server, name, pooler, ports, sandboxRoot, pageDrawChild } = bringing;
  const file = await received(bringing);
  const jobs = openDatabase({
    ...{ connectionString: pooler.url(name, jobLogin), tables, connections: 2 },
    onUnrecorded: () => undefined,
  });
  try {
    const sandbox = plainSandbox({ root: sandboxRoot });
    const clean: CheckPorts['scanner'] = {
      ping: () => Promise.resolve({ ok: true, version: '1.4.7' }),
      canary: () => Promise.resolve({ ok: true }),
      signatureAge: () => Promise.resolve({ ok: true, ageSeconds: 60 }),
      // The hash of a part is taken of what the scanner read.
      scan: async (bytes) => {
        for await (const piece of bytes instanceof Uint8Array ? [bytes] : bytes) assert.ok(piece);
        return { outcome: 'clean' };
      },
    };
    const outcome = await checkFile(
      {
        ...{ store: ports.store, logger: ports.logger, sandboxRoot, scanner: clean },
        keys: { ...ports.keys, release: () => Promise.resolve({ ok: true }) },
        ...{ sandbox, pythonSandbox: sandbox, pageDrawChild },
        fileCheckChild: {
          program: ['node', '--disable-wasm-trap-handler', '--disable-proto=throw', worker],
          code: [],
        },
        childLimits: { ...fileCheckLimits, processes },
        surveyLimits: { ...surveyLimits, processes },
        now: () => new Date(),
      },
      halvesOf(bringing, jobs, file),
      { sinceCanary: 0, wasDown: false },
    );
    assert.deepEqual(outcome, { outcome: 'sealed', parts: 1 });
  } finally {
    await jobs.end();
  }
  return server.sql(name, `SELECT id FROM files.part WHERE received_file_id = '${file}'`);
}

async function received({ dispatch, bytes }: Bringing): Promise<string> {
  const call = async (operation: string, input: object): Promise<Record<string, unknown>> => {
    const answer = await dispatch({
      ...{ name: `file.upload.${operation}`, caller: 'session', token: tokenOf('worker') },
      ...{ input: { practice: a1, ...input }, key: randomUUID() },
    });
    assert.ok('output' in answer, JSON.stringify(answer));
    return answer.output as Record<string, unknown>;
  };
  const { upload } = await call('begin', { declared_size: bytes.length });
  await call('chunk', { upload, offset: 0, bytes: Buffer.from(bytes).toString('base64') });
  const { received_file: file } = await call('complete', { upload, file_name: 'invented.pdf' });
  return String(file);
}

/**
 * Stands in for the feeder: the first half runs in a step that is added to the job of the file,
 * and the second in the one that the upload queued. Both are of one job, and so of one scope.
 */
function halvesOf(
  { server, name }: Bringing,
  jobs: ReturnType<typeof openDatabase>,
  file: string,
): Halves {
  const [step, firm, job] = server
    .sql(name, `SELECT id, firm_id, job_id FROM queue.step WHERE subject_id = '${file}'`)
    .split('|');
  server.sql(
    name,
    `UPDATE queue.step SET due_at = clock_timestamp() WHERE id = '${step ?? ''}';
     SELECT queue.step_add('${firm ?? ''}', '${job ?? ''}', 'file.check', 'received_file', '${file}',
                           clock_timestamp(), 5::smallint)`,
  );
  const leases = server
    .script(
      name,
      'rcm_queue',
      `SELECT id || ' ' || encode(token, 'hex')
         FROM queue.take('reading', 'node', '{file.check}', 100, 1000);`,
    )
    .split('\n')
    .map((row): Lease => {
      const [id = '', token = ''] = row.split(' ');
      return { step: id, token: Buffer.from(token, 'hex') };
    });
  const own = leases.find((lease) => lease.step === step);
  const added = leases.find((lease) => lease.step !== step);
  assert.ok(own && added, 'the two steps were not taken');
  return {
    begin: async (work) => {
      const answer = await jobs.inStep(added.step, added.token, async (tx) => ({
        value: await work({ ...tx, principal: { ...tx.principal, stepId: own.step } }),
        end: 'finish',
      }));
      return 'value' in answer ? { answer: 'begun', value: answer.value } : answer;
    },
    extend: () => Promise.resolve('extended'),
    store: (act, work, whenUsedUp) => jobs.actStep(own.step, own.token, act, work, whenUsedUp),
  };
}
