import assert from 'node:assert/strict';
import { connect, createServer, type Socket } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { inspect } from 'node:util';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { Client } from 'pg';
import { DatabaseError } from './errors.ts';
import {
  openDatabase,
  type StepDatabase,
  type StepEnd,
  type StepPrincipal,
  type StepTransaction,
  type Transaction,
} from './index.ts';
import {
  a1,
  a2,
  adminA,
  adminB,
  b1,
  billerA,
  firmA,
  firmB,
  fixture,
  formsOf,
  item1,
  item2,
  leased,
  note1,
  queued,
  role,
  rowsOf,
  runOut,
  subject,
  taken,
  uuid,
  type Step,
  type Taken,
} from './test-support/steps.ts';

const server = startServer();
let name: string;
/** A database where the role waits for a lock for a moment only. */
let impatient: string;
/** A database whose functions a test replaces. */
let replaced: string;
let pooler: Pooler;
let db: StepDatabase;
const opened: StepDatabase[] = [];

const warnings: string[] = [];
process.on('warning', (warning) => void warnings.push(`${warning.name}: ${warning.message}`));
/** Rejections of this file that nobody took. */
const untaken: unknown[] = [];
process.on('unhandledRejection', (reason) => void untaken.push(reason));
const complaints = async (): Promise<unknown[]> => {
  // Each is told on a later turn of the loop.
  await new Promise((resolve) => setImmediate(resolve));
  return [...warnings, ...untaken];
};

function database(connections: number, more: { url?: string; workLimit?: number } = {}) {
  const made = openDatabase({
    connectionString: more.url ?? pooler.url(name, role),
    tables: [
      ...tables,
      { name: 'sample.note', lockPlace: { place: 3, within: 0 } },
      { name: 'sample.item', lockPlace: { place: 5, within: 0 } },
    ],
    connections,
    ...(more.workLimit === undefined ? {} : { workLimit: more.workLimit }),
  });
  opened.push(made);
  return made;
}

before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  [impatient, replaced] = [`${name}_impatient`, `${name}_replaced`];
  for (const copy of [impatient, replaced]) {
    server.sql('postgres', `CREATE DATABASE ${copy} TEMPLATE ${name}`);
  }
  // Elsewhere as long as the product lets it, which no busy machine comes near.
  server.sql(impatient, `ALTER ROLE ${role} IN DATABASE ${impatient} SET lock_timeout = '50ms'`);
  pooler = await productPooler(server, (login) =>
    login.name === role ? { ...login, connections: 2, pool: { wait: 10_000, clients: 60 } } : login,
  );
  db = database(2);
});

/** A test that hangs is ended by its own time-out, which does not keep the process alive. */
const awake = setInterval(() => undefined, 1000);
after(async () => {
  clearInterval(awake);
  await Promise.all(opened.map((one) => one.end()));
  server.stop();
});
const patience = { timeout: 60_000 };

const sql = (text: string): string => server.sql(name, text);
const notes = (body: string): number =>
  Number(sql(`SELECT count(*) FROM sample.note WHERE body = '${body}'`));
const add = (tx: StepTransaction, body: string): Promise<unknown> =>
  tx.query('INSERT INTO sample.note (id, firm_id, body) VALUES (pg_catalog.uuidv7(), $1, $2)', [
    tx.principal.firmId,
    body,
  ]);
const pidOf = async (tx: Pick<Transaction, 'query'>): Promise<number> =>
  (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]?.pid ?? 0;
const jobState = ({ job }: Step): string =>
  sql(`SELECT state FROM identity.job WHERE id = '${job}'`);
const stepState = ({ id }: Step): string =>
  sql(`SELECT concat_ws(' ', state, failed_code, failures) FROM queue.step WHERE id = '${id}'`);
/** Work that writes nothing and ends as it is told. */
const only =
  <End extends StepEnd>(end: End) =>
  (): Promise<{ value: null } & End> =>
    Promise.resolve({ value: null, ...end });
const finish = only({ end: 'finish' });

async function refused(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('it was not refused');
}
const seen = (error: unknown): string =>
  error instanceof DatabaseError
    ? `${error.kind} ${String(error.code)}`
    : `not of the database: ${String(error)}`;

async function until(isSo: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!isSo()) {
    assert.ok(Date.now() < deadline, what);
    await pause(20);
  }
}
const waiting = (of: string, count = 1): Promise<void> =>
  until(
    () =>
      server.sql(
        'postgres',
        `SELECT count(*) FROM pg_stat_activity WHERE datname = '${of}' AND wait_event_type = 'Lock'`,
      ) === String(count),
    'nobody waits for the lock',
  );
const ended = (pid: number): Promise<void> =>
  until(
    () => sql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${String(pid)}`) === '0',
    'the server still holds the connection',
  );

/** A row that another transaction holds, from here until the work is over. */
async function whileHeld<T>(of: string, row: string, work: () => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: server.url(of) });
  await client.connect();
  try {
    await client.query(`BEGIN; SELECT FROM ${row} FOR NO KEY UPDATE`);
    return await work();
  } finally {
    await client.end();
  }
}
/** How often a connection was made to the pooler. */
const logins = (): number => (pooler.log().match(/login attempt/g) ?? []).length;
const envelope = ({ id }: Step): string => `queue.step WHERE id = '${id}'`;

/** Makes a person's one practice his no more, or his again. */
const assigned = (person: string, isHis: boolean): string =>
  sql(`UPDATE identity.practice_assignment SET state = '${isHis ? 'in_force' : 'ended'}',
              ended_at = ${isHis ? 'NULL' : 'clock_timestamp()'} WHERE account_id = '${person}'`);
const personIs = (person: string, state: string): string =>
  sql(`UPDATE identity.account SET state = '${state}' WHERE id = '${person}'`);
const firmIs = (firm: string, state: string): string =>
  sql(`UPDATE identity.firm SET state = '${state}',
              restricted_administration = ${state === 'closed' ? 'NULL' : 'false'} WHERE id = '${firm}'`);
const jobIs = ({ job }: Step, state: string): string =>
  sql(`UPDATE identity.job SET state = '${state}', finished_at = now(),
              end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${job}'`);

/** What the readers of the scope say, on the connection of the work or on any other. */
const readers = `SELECT platform.scope_kind() AS kind, platform.scope_origin() AS origin,
  platform.scope_firm()::text AS firm, platform.scope_account()::text AS account,
  platform.scope_all() AS all, platform.scope_practices()::text[] AS practices,
  platform.scope_purpose() AS purpose, platform.scope_has('claim.read') AS reads`;

/**
 * Stands between the pool and the pooler. It keeps what the pool sends, and ends the
 * connection of the next COMMIT when it is told to: after the server has answered it, or
 * before the server has heard of it.
 */
async function relay(t: TestContext): Promise<{
  url: string;
  texts: () => string[];
  sent: () => Buffer;
  lose: (at: 'after' | 'before') => void;
}> {
  const url = new URL(pooler.url(name, role));
  const [host, port] = [url.hostname, Number(url.port)];
  let losing: 'after' | 'before' | null = null;
  const near = new Set<Socket>();
  const streams: Buffer[][] = [];
  const between = createServer((socket) => {
    const far = connect(port, host);
    const stream: Buffer[] = [];
    streams.push(stream);
    near.add(socket);
    let isAwaited = false;
    const cut = (): void => {
      losing = null;
      socket.destroy();
      far.destroy();
    };
    socket.on('data', (sent) => {
      assert.ok(typeof sent !== 'string');
      stream.push(sent);
      const isCommit = sent.includes('COMMIT');
      if (isCommit && losing === 'before') {
        cut();
        return;
      }
      isAwaited ||= isCommit && losing === 'after';
      far.write(sent);
    });
    far.on('data', (answer) => {
      if (!isAwaited) socket.write(answer);
      else if (answer.includes('COMMIT')) cut();
    });
    for (const [one, other] of [
      [socket, far],
      [far, socket],
    ] as const) {
      one.on('error', () => other.destroy());
      one.on('close', () => {
        near.delete(socket);
        other.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of near) socket.destroy();
    between.close();
  });
  const address = between.address();
  assert.ok(address !== null && typeof address === 'object');
  url.port = String(address.port);
  /** The texts of the statements: of every message but the first, a letter and a length. */
  const textsOf = (stream: Buffer): string[] => {
    const texts: string[] = [];
    let at = stream.readInt32BE(0);
    while (at < stream.length) {
      const [kind, length] = [stream.toString('latin1', at, at + 1), stream.readInt32BE(at + 1)];
      if (kind === 'P' || kind === 'Q') {
        texts.push(stream.toString('latin1', at + 5, at + 1 + length).replaceAll('\0', ''));
      }
      at += 1 + length;
    }
    return texts;
  };
  return {
    url: url.href,
    texts: () => streams.flatMap((stream) => textsOf(Buffer.concat(stream))),
    sent: () => Buffer.concat(streams.flat()),
    lose: (at) => (losing = at),
  };
}

/** A limit that no other timer of the process has, and that comes when the test says so. */
const limit = 2017;
function limitByHand(t: TestContext): { comes: () => void; isSet: () => boolean } {
  const real = globalThis.setTimeout;
  const due: (() => void)[] = [];
  t.mock.method(globalThis, 'setTimeout', ((call: () => void, time?: number) => {
    if (time !== limit) return real(call, time);
    due.push(call);
    return real(() => undefined, 0);
  }) as typeof setTimeout);
  return { comes: () => due.pop()?.(), isSet: () => due.length > 0 };
}

test('inStep: the work runs under the scope of its job, and its effect is kept with its end [ADR-014, FR-P2-067, SR-P2-024]', async () => {
  const [one, other] = queued(server, name, { count: 2 });
  assert.ok(one && other);
  const [first, last] = [taken(server, name, one), taken(server, name, other)];
  // The second take came for a step that the first had taken with it.
  assert.ok(first && last === null);
  const answer = await db.inStep(first.id, first.token, async (tx) => {
    assert.deepEqual(tx.principal, {
      stepId: first.id,
      jobId: first.job,
      kind: 'sample.kind',
      subject: { kind: 'sample', id: subject },
      purpose: 'sample.run_notes',
      accountId: billerA,
      firmId: firmA,
      firmState: 'active',
      restrictedAdministration: false,
      everyPractice: false,
      practices: [a1],
      permissions: [
        { name: 'claim.read', mark: 'firm' },
        { name: 'claim.work', mark: 'assigned' },
      ],
    } satisfies StepPrincipal);
    assert.deepEqual(await tx.query(readers), [
      {
        kind: 'job',
        origin: 'person',
        firm: firmA,
        account: billerA,
        all: false,
        practices: [a1],
        purpose: 'sample.run_notes',
        reads: true,
      },
    ]);
    assert.deepEqual(await tx.query('SELECT id::text AS id FROM identity.practice'), [{ id: a1 }]);
    await add(tx, 'of a step that finished');
    assert.equal(notes('of a step that finished'), 0, 'nothing is seen outside before the end');
    // Of what stands beside the end, nothing but the value comes back.
    return { value: { made: 1 }, end: 'finish' as const };
  });
  assert.deepEqual(answer, { answer: 'finished', value: { made: 1 } });
  assert.equal(notes('of a step that finished'), 1);
  assert.deepEqual([stepState(first), jobState(first)], ['', 'running']);

  // The last step of the job ends the job.
  runOut(server, name, other.id);
  const again = taken(server, name, other);
  assert.ok(again);
  assert.deepEqual(await db.inStep(again.id, again.token, finish), {
    answer: 'job_done',
    value: null,
  });
  assert.deepEqual([stepState(again), jobState(again)], ['', 'done']);

  // A person of all practices, whose job reaches them all.
  const wide = leased(server, name, { person: adminA, practices: null });
  await db.inStep(wide.id, wide.token, async (tx) => {
    assert.deepEqual(
      [tx.principal.everyPractice, tx.principal.practices, tx.principal.permissions],
      [true, [], []],
    );
    assert.deepEqual(await tx.query('SELECT id::text AS id FROM identity.practice ORDER BY id'), [
      { id: a1 },
      { id: a2 },
    ]);
    return finish();
  });
});

test('inStep: a refusal of the opener is an answer, runs no work and leaves the connection clean [ADR-014, SR-P2-006]', async () => {
  const one = database(1);
  let ran = 0;
  const work = async (tx: StepTransaction) => {
    ran += 1;
    await add(tx, 'of a refused step');
    return finish();
  };
  const served = leased(server, name);
  let pid = 0;
  await one.inStep(served.id, served.token, async (tx) => {
    pid = await pidOf(tx);
    return finish();
  });
  const client = new Client({ connectionString: pooler.url(name, role) });
  await client.connect();
  const ask = (text: string) =>
    client.query({ text, queryMode: 'extended' } as { text: string }).then(({ rows }) => {
      return rows as Record<string, unknown>[];
    });
  const before = logins();
  const expect = async (answer: string, { id, token }: Pick<Taken, 'id' | 'token'>) => {
    assert.deepEqual(await one.inStep(id, token, work), { answer });
    // Whoever gets that server connection next has no scope.
    await ask('BEGIN');
    const [row] = await ask(`${readers}, pg_backend_pid() AS pid`);
    await ask('ROLLBACK');
    assert.deepEqual(row, {
      ...{ kind: null, origin: null, firm: null, account: null, all: null },
      ...{ practices: null, purpose: null, reads: null, pid },
    });
  };
  try {
    const of = leased(server, name);
    const stands = rowsOf(server, name, of);
    await expect('gone', { id: of.id, token: leased(server, name).token });
    await expect('gone', { id: uuid('ff'), token: of.token });
    // Fewer than 32 bytes, more of them, and none: whatever is wrong has one answer.
    for (const token of [
      of.token.subarray(0, 31),
      Buffer.concat([of.token, Buffer.from([0])]),
      Buffer.alloc(0),
    ]) {
      await expect('gone', { id: of.id, token });
    }
    for (const [answer, change, back] of [
      ['rights_gone', () => assigned(billerA, false), () => assigned(billerA, true)],
      ['person_stopped', () => personIs(billerA, 'suspended'), () => personIs(billerA, 'active')],
      ['firm_closed', () => firmIs(firmA, 'closed'), () => firmIs(firmA, 'active')],
    ] as const) {
      change();
      try {
        await expect(answer, of);
      } finally {
        back();
      }
    }
    assert.equal(rowsOf(server, name, of), stands, 'nothing of the step or its job changed');
    jobIs(of, 'stopped');
    await expect('ended', of);
  } finally {
    await client.end();
  }
  assert.deepEqual([ran, notes('of a refused step')], [0, 0]);
  // The connection was kept each time, not ended.
  assert.equal(logins(), before);

  // A suspended firm is not refused: its state is told, and what to do with it is the caller's.
  const suspended = leased(server, name);
  firmIs(firmA, 'suspended_contract');
  try {
    const answer = await one.inStep(suspended.id, suspended.token, (tx) =>
      Promise.resolve({ value: tx.principal.firmState, end: 'finish' as const }),
    );
    assert.deepEqual(answer, { answer: 'job_done', value: 'suspended_contract' });
  } finally {
    firmIs(firmA, 'active');
  }

  assert.equal(ran, 0);
});

test('inStep: rights that changed while the step was waited for are "changed", and then what they are [ADR-014]', async () => {
  const of = leased(server, name);
  let ran = 0;
  const work = () => {
    ran += 1;
    return finish();
  };
  try {
    const answer = await whileHeld(name, envelope(of), async () => {
      const call = db.inStep(of.id, of.token, work);
      await waiting(name);
      assigned(billerA, false);
      return { call };
    });
    assert.deepEqual(await answer.call, { answer: 'changed' });
    assert.deepEqual(await db.inStep(of.id, of.token, work), { answer: 'rights_gone' });
  } finally {
    assigned(billerA, true);
  }
  assert.equal(ran, 0);
  // The word is for the opener alone: the same failure of the work is a failure.
  const error = await refused(
    db.inStep(of.id, of.token, async (tx) => {
      await tx.query('SELECT sample.conflict()');
      return finish();
    }),
  );
  assert.equal(seen(error), 'serialization 40001');
});

test('inStep: a step that waits again is kept with what was written, and is taken with another token [ADR-014]', async () => {
  const of = leased(server, name);
  const answer = await db.inStep(of.id, of.token, async (tx) => {
    await add(tx, 'before a wait');
    return { value: 'later', end: 'retry', waitSeconds: 0, counted: true };
  });
  assert.deepEqual(answer, { answer: 'waits', value: 'later' });
  assert.deepEqual([notes('before a wait'), stepState(of)], [1, 'ready 1']);
  assert.deepEqual(await db.inStep(of.id, of.token, finish), { answer: 'gone' });
  const again = taken(server, name, of);
  assert.ok(again && !again.token.equals(of.token));
  // One that is not counted, for as long as it was told.
  assert.equal(
    (
      await db.inStep(
        again.id,
        again.token,
        only({ end: 'retry', waitSeconds: 86_400, counted: false }),
      )
    ).answer,
    'waits',
  );
  assert.equal(stepState(of), 'ready 1');
  assert.equal(
    sql(
      `SELECT due_at BETWEEN now() + interval '23 hours' AND now() + interval '24 hours'
         FROM queue.step WHERE id = '${of.id}'`,
    ),
    't',
  );
  assert.equal(taken(server, name, of), null);
});

test('inStep: the last failure that is allowed fails the step, with what its handler writes [ADR-014]', async () => {
  const last = { end: 'retry', waitSeconds: 0, counted: true } as const;
  const of = leased(server, name, { failures: 2 });
  const handles: StepTransaction[] = [];
  let runs = 0;
  let sameTransaction: unknown[] = [];
  const idOf = async (tx: StepTransaction) =>
    (await tx.query<{ id: string }>('SELECT pg_current_xact_id()::text AS id'))[0]?.id;
  const answer = await db.inStep(
    of.id,
    of.token,
    async (tx) => {
      handles.push(tx);
      await add(tx, 'of the last failure');
      sameTransaction = [await idOf(tx)];
      return { value: 'failed', ...last };
    },
    async (tx) => {
      runs += 1;
      assert.notEqual(tx, handles[0]);
      assert.equal(tx.principal.stepId, of.id);
      // The work has ended: only the handler's own handle sends now.
      const [first] = handles;
      assert.ok(first);
      assert.match(String(await refused(add(first, 'late'))), /this handle is over/);
      handles.push(tx);
      sameTransaction.push(await idOf(tx));
      await add(tx, 'of the handler');
    },
  );
  assert.deepEqual(answer, { answer: 'failed', value: 'failed' });
  assert.deepEqual([runs, sameTransaction[0]], [1, sameTransaction[1]]);
  assert.deepEqual(
    ['of the last failure', 'of the handler', 'late'].map(notes),
    [1, 1, 0],
    'both parts are kept',
  );
  assert.deepEqual([stepState(of), jobState(of)], ['failed failures_used_up 3', 'failed']);
  assert.ok(handles[1]);
  assert.match(String(await refused(add(handles[1], 'later'))), /this handle is over/);

  // Without a handler the step fails all the same.
  const plain = leased(server, name, { failures: 2 });
  assert.equal((await db.inStep(plain.id, plain.token, only(last))).answer, 'failed');
  assert.deepEqual([stepState(plain), jobState(plain)], ['failed failures_used_up 3', 'failed']);

  // It is not asked when the failure is not counted, or is not the last.
  const never = (): Promise<never> => assert.fail('the handler ran');
  for (const [failures, counted] of [
    [2, false],
    [1, true],
  ] as const) {
    const waits = leased(server, name, { failures });
    const end = only({ ...last, counted });
    assert.equal((await db.inStep(waits.id, waits.token, end, never)).answer, 'waits');
  }
});

test('inStep: a handler that fails leaves the step as it was, and its locks follow those of the work [ADR-014, ADR-055]', async () => {
  const last = { end: 'retry', waitSeconds: 0, counted: true } as const;
  const of = leased(server, name, { failures: 2 });
  const stands = rowsOf(server, name, of);
  const stop = new Error('the handler stops');
  const work = async (tx: StepTransaction) => {
    await add(tx, 'before a handler that fails');
    await tx.takeLocks([{ table: 'sample.item', ids: [item1] }]);
    return { value: null, ...last };
  };
  const during = async (handler: (tx: StepTransaction) => Promise<void>): Promise<unknown> => {
    const error = await refused(db.inStep(of.id, of.token, work, handler));
    assert.equal(rowsOf(server, name, of), stands);
    return error;
  };
  assert.equal(await during(() => Promise.reject(stop)), stop);
  assert.equal(
    seen(
      await during(async (tx) => {
        await tx.query('SELECT 1 / 0').catch(() => undefined);
      }),
    ),
    'defect null',
  );
  const early = await during((tx) => {
    tx.query('SELECT 1').catch(() => undefined);
    return Promise.resolve();
  });
  assert.match(String(early), /the work ended while/);
  // Place 3 after the place 5 that the work took.
  assert.match(
    String(
      await during(async (tx) => {
        await tx.takeLocks([{ table: 'sample.note', ids: [note1] }]);
      }),
    ),
    /locks are taken in ascending place/,
  );
  assert.equal(notes('before a handler that fails'), 0);
});

test('inStep: a step that fails for good fails its job [ADR-014]', async () => {
  const of = leased(server, name);
  const never = (): Promise<never> => assert.fail('the handler ran');
  const answer = await db.inStep(
    of.id,
    of.token,
    async (tx) => {
      await add(tx, 'of a step that failed');
      return { value: 7, end: 'fail' };
    },
    never,
  );
  assert.deepEqual(answer, { answer: 'failed', value: 7 });
  assert.equal(notes('of a step that failed'), 1);
  assert.deepEqual([stepState(of), jobState(of)], ['failed failures_used_up 3', 'failed']);
});

test('inStep: a lease that is lost before the end answers "gone", and nothing of the work is kept [ADR-014]', async () => {
  // Nobody else can take the step while its transaction runs, though its lease has run out.
  const held = leased(server, name);
  runOut(server, name, held.id);
  const kept = await db.inStep(held.id, held.token, () => {
    assert.equal(taken(server, name, held), null);
    return finish();
  });
  assert.equal(kept.answer, 'job_done');

  for (const end of [
    { end: 'finish' },
    { end: 'retry', waitSeconds: 0, counted: true },
    { end: 'fail' },
  ] as const) {
    const of = leased(server, name, { failures: 2 });
    const stands = rowsOf(server, name, of);
    const answer = await db.inStep(of.id, of.token, async (tx) => {
      await add(tx, 'of a lost lease');
      await tx.query('SELECT sample.take_away($1)', [of.id]);
      return { value: 'not told', ...end };
    });
    assert.deepEqual(answer, { answer: 'gone' }, end.end);
    assert.equal(rowsOf(server, name, of), stands);
  }
  // And in the handler, after the retry has answered.
  const of = leased(server, name, { failures: 2 });
  assert.deepEqual(
    await db.inStep(
      of.id,
      of.token,
      only({ end: 'retry', waitSeconds: 0, counted: true }),
      async (tx) => {
        await add(tx, 'of a lost lease');
        await tx.query('SELECT sample.take_away($1)', [of.id]);
      },
    ),
    { answer: 'gone' },
  );
  assert.equal(notes('of a lost lease'), 0);

  // Taken again by another before its transaction began: the first holder opens nothing.
  runOut(server, name, of.id);
  const next = taken(server, name, of);
  assert.ok(next);
  assert.deepEqual(await db.inStep(of.id, of.token, finish), { answer: 'gone' });
  assert.equal((await db.inStep(next.id, next.token, finish)).answer, 'job_done');
});

test('inStep: a work that throws keeps nothing, and its error is thrown on [ADR-014, ADR-041]', async () => {
  const of = leased(server, name);
  const stands = rowsOf(server, name, of);
  const stop = new Error('the work stops');
  const thrown = await refused(
    db.inStep(of.id, of.token, async (tx) => {
      await add(tx, 'of a work that throws');
      throw stop;
    }),
  );
  assert.equal(thrown, stop);
  const failed = await refused(
    db.inStep(of.id, of.token, async (tx) => {
      await add(tx, 'of a work that throws');
      await tx.query('SELECT 1 / 0');
      return finish();
    }),
  );
  assert.equal(seen(failed), 'defect 22012');
  // A failure that the work kept to itself, and a call that it left on the way.
  const swallowed = await refused(
    db.inStep(of.id, of.token, async (tx) => {
      await add(tx, 'of a work that throws');
      await tx.query('SELECT 1 / 0').catch(() => undefined);
      return finish();
    }),
  );
  assert.equal(seen(swallowed), 'defect null');
  const early = await refused(
    db.inStep(of.id, of.token, (tx) => {
      add(tx, 'of a work that throws').catch(() => undefined);
      return finish();
    }),
  );
  assert.match(String(early), /the work ended while/);
  // A commit that the database refuses takes the end back with the effect.
  const unkept = await refused(
    db.inStep(of.id, of.token, async (tx) => {
      await add(tx, 'of a work that throws');
      await tx.query('UPDATE sample.item SET note_id = $2 WHERE id = $1', [item1, uuid('ff')]);
      return finish();
    }),
  );
  assert.equal(seen(unkept), 'reference 23503');
  assert.equal(notes('of a work that throws'), 0);
  assert.equal(rowsOf(server, name, of), stands, 'the lease is as it was');
  // The holder of the lease runs it again.
  assert.equal((await db.inStep(of.id, of.token, finish)).answer, 'job_done');
});

test('inStep: the handle refuses the ends of a step, the stop of a job and an opener [ADR-014, LD-199]', async () => {
  const of = leased(server, name);
  const words = {
    step_finish: `SELECT queue.step_finish($1, $2)`,
    step_retry: `WITH e AS (SELECT queue . "step_retry"($1, $2, 0, true)) SELECT * FROM e`,
    step_fail: `SELECT queue.Step_Fail($1, $2)`,
    job_stop: `SELECT queue.JOB_STOP($1, $2)`,
    scope_begin: `SELECT * FROM platform.scope_begin_step($1, $2)`,
    'platform.audit_append': `SELECT platform.audit_append('note.add', 'done')`,
    set_config: `SELECT set_config('rcm.scope_head', 'ff', true)`,
  };
  await db.inStep(of.id, of.token, async (tx) => {
    const everywhere = async (on: StepTransaction): Promise<void> => {
      for (const [word, text] of Object.entries(words)) {
        const error = await refused(on.query(text, [of.id, of.token]));
        assert.ok(error instanceof Error && !(error instanceof DatabaseError), word);
        assert.equal(error.message, `a statement of the work may not hold ${word}`);
      }
      assert.match(
        String(await refused(on.query('COMMIT'))),
        /a statement of the work begins with SELECT/,
      );
    };
    await everywhere(tx);
    await tx.attempt(everywhere);
    // Nothing of it was sent, and no event is written by a step's handle.
    assert.deepEqual(await tx.query('SELECT 1 AS one'), [{ one: 1 }]);
    assert.equal('audit' in tx, false);
    return finish();
  });

  // The handler of the last failure has the same handle.
  const last = leased(server, name, { failures: 2 });
  let heard = '';
  await db.inStep(
    last.id,
    last.token,
    only({ end: 'retry', waitSeconds: 0, counted: true }),
    async (tx) => {
      heard = String(await refused(tx.query(words.step_finish, [last.id, last.token])));
    },
  );
  assert.match(heard, /may not hold step_finish/);
});

test('inStep: the handle refuses to hand out, to lengthen and to queue steps, in every way they are written [ADR-014, LD-199]', async () => {
  const of = leased(server, name);
  const other = leased(server, name, { person: adminB, practices: [b1] });
  const ofB = rowsOf(server, name, other);
  const plain = ['take', 'extend', 'sweep'].map((word) => [word, `queue.${word}`]);
  const names = ['job_settle', 'job_open', 'enqueue'].map((word) => [word, word]);
  const calls = [...plain, ...names].flatMap(([word = '', said = '']) =>
    [
      `SELECT * FROM queue.${word}($1)`,
      `select queue.${word}($1)`,
      `SELECT QUEUE.${word.toUpperCase()}($1)`,
      `SELECT "queue"."${word}"($1)`,
      `SELECT "queue" . "${word}" ($1)`,
      `SELECT queue\n\t.\r\n${word}($1)`,
      `SELECT queue/* one /* inside */ another */./**/${word}($1)`,
      `SELECT queue -- a remark . x\n . -- and one\r "${word}"($1)`,
      `SELECT test.queue.${word}($1)`,
      `SELECT 1 AS queue, queue.step_key(1), queue.${word}($1)`,
      `WITH held AS (SELECT * FROM queue.${word}($1)) SELECT * FROM held`,
      `SELECT queue.step_key(queue . ${word}($1))`,
      // What looks like a remark and stands in a text is none.
      `SELECT '/*' AS a, queue/**/.${word}($1), '*/' AS b`,
      `SELECT '--' AS a, queue. ${word}($1)`,
    ].map((text) => [said, text]),
  );
  const others = [
    // The two that were shown to work: a lease of another firm, and an end past the words.
    [
      'queue.take',
      `SELECT id, token FROM queue.take('normal', 'none', '{sample.kind}', 100, 1000)`,
    ],
    [
      'ts_stat',
      `SELECT * FROM ts_stat('SELECT to_tsvector(queue.step_' || 'finish(''${of.id}'', ''\\x${of.token.toString('hex')}''))')`,
    ],
    ['ts_stat', `SELECT * FROM pg_catalog."TS_STAT"('SELECT 1', 'a')`],
    // It runs a text as a statement too.
    ['ts_rewrite', `SELECT Ts_Rewrite('a'::tsquery, 'SELECT queue.step_' || 'finish()')`],
    ['enqueue', `SELECT queue.enqueue_platform($1)`],
  ];
  const answer = await db.inStep(of.id, of.token, async (tx) => {
    for (const on of [tx, null]) {
      const walk = async (handle: StepTransaction): Promise<void> => {
        for (const [word = '', text = ''] of [...calls, ...others]) {
          const error = await refused(handle.query(text));
          assert.ok(error instanceof Error && !(error instanceof DatabaseError), text);
          assert.equal(error.message, `a statement of the work may not hold ${word}`, text);
        }
      };
      await (on ? walk(on) : tx.attempt(walk));
    }
    // The three plain words are ordinary ones anywhere else.
    assert.deepEqual(
      await tx.query(
        `SELECT take, extend, work_queue.sweep, queue.taken, 'we take. queue' AS said, 1 AS queue
           FROM (VALUES (1, 2, 3)) AS work_queue (take, extend, sweep), (VALUES (4)) AS queue (taken)`,
      ),
      [{ take: 1, extend: 2, sweep: 3, taken: 4, said: 'we take. queue', queue: 1 }],
    );
    return finish();
  });
  assert.equal(answer.answer, 'job_done');
  assert.equal(rowsOf(server, name, other), ofB);
});

test('inStep: an end that is none is a defect before anything of it is sent [ADR-014]', async () => {
  const of = leased(server, name);
  const stands = rowsOf(server, name, of);
  const retry = { value: 1, end: 'retry', counted: true };
  const wrong: unknown[] = [
    ...[-1, 86_401, 1.5, Number.NaN, Infinity, '5', null, undefined].map((waitSeconds) => ({
      ...retry,
      waitSeconds,
    })),
    { ...retry, waitSeconds: 5, counted: undefined },
    { ...retry, waitSeconds: 5, counted: 'yes' },
    { value: 1, end: 'done' },
    { value: 1, end: 'toString' },
    { value: 1 },
    'finish',
    null,
    undefined,
  ];
  for (const given of wrong) {
    const error = await refused(
      db.inStep(of.id, of.token, async (tx) => {
        await add(tx, 'before an end that is none');
        return given as { value: number; end: 'finish' };
      }),
    );
    // With no code: the database was not asked, which would have refused some of them too.
    assert.equal(seen(error), 'defect null', inspect(given));
  }
  assert.equal(notes('before an end that is none'), 0);
  assert.equal(rowsOf(server, name, of), stands);
});

test('inStep: an answer of the database that is not known is a defect, and nothing is kept [ADR-014]', async () => {
  const other = database(1, { url: pooler.url(replaced, role) });
  const answering = (what: string, body: string): string =>
    server.sql(
      replaced,
      `CREATE OR REPLACE FUNCTION ${what} RETURNS text LANGUAGE sql AS $$ ${body} $$`,
    );
  const of = leased(server, replaced, { failures: 2 });
  const stands = rowsOf(server, replaced, of);
  const last = only({ end: 'retry', waitSeconds: 0, counted: true });
  const writes =
    (end: typeof finish | typeof last | (() => Promise<{ value: null; end: 'fail' }>)) =>
    async (tx: StepTransaction) => {
      await add(tx, 'before an unknown answer');
      return end();
    };
  for (const [what, end] of [
    ['step_finish(step uuid, token bytea)', finish],
    ['step_retry(step uuid, token bytea, wait_seconds integer, counted boolean)', last],
    ['step_fail(step uuid, token bytea)', only({ end: 'fail' })],
  ] as const) {
    // One that is no answer of any, one that is of another end, and none.
    for (const body of [`SELECT 'maybe'`, `SELECT 'opened'`, 'SELECT NULL::text']) {
      answering(`queue.${what}`, body);
      const error = await refused(other.inStep(of.id, of.token, writes(end)));
      assert.equal(seen(error), 'defect null', `${what}: ${body}`);
    }
  }
  answering('queue.job_stop(step uuid, token bytea)', `SELECT 'ended'`);
  assert.equal(seen(await refused(other.stopJob(of.id, of.token))), 'defect null');
  for (const body of [
    'SELECT NULL::uuid, NULL::text WHERE false',
    `SELECT ids[1], 'stopped'`,
    `SELECT uuidv7(), 'extended'`,
  ]) {
    server.sql(
      replaced,
      `CREATE OR REPLACE FUNCTION queue.extend(ids uuid[], tokens bytea[])
         RETURNS TABLE (id uuid, answer text) LANGUAGE sql AS $$ ${body} $$`,
    );
    const error = await refused(other.extendLeases([{ step: of.id, token: of.token }]));
    assert.equal(seen(error), 'defect null', body);
  }

  // The opener: no row, and an answer that is not one of its own.
  const columns = `answer text, step_id uuid, job_id uuid, kind text, subject_kind text, subject_id uuid,
    purpose text, account_id uuid, firm_id uuid, firm_state text, restricted_administration boolean,
    every_practice boolean, practices uuid[], permissions text[], marks text[]`;
  const none = columns
    .split(',')
    .slice(1)
    .map((column) => `NULL::${column.trim().split(' ')[1] ?? ''}`)
    .join(', ');
  for (const body of [
    `SELECT 'opened', ${none} WHERE false`,
    `SELECT 'maybe', ${none}`,
    `SELECT 'changed', ${none}`,
    `SELECT NULL::text, ${none}`,
  ]) {
    server.sql(
      replaced,
      `CREATE OR REPLACE FUNCTION platform.scope_begin_step(step uuid, token bytea)
         RETURNS TABLE (${columns}) LANGUAGE sql AS $$ ${body} $$`,
    );
    const error = await refused(other.inStep(of.id, of.token, () => assert.fail('the work ran')));
    assert.equal(seen(error), 'defect null', body);
  }
  assert.equal(rowsOf(server, replaced, of), stands);
  assert.equal(
    server.sql(replaced, `SELECT count(*) FROM sample.note WHERE id <> '${note1}'`),
    '0',
  );
});

test('inStep: the handle is over with the work, before the step is ended [ADR-041]', async () => {
  const of = leased(server, name);
  let kept: StepTransaction | undefined;
  await db.inStep(of.id, of.token, (tx) => {
    kept = tx;
    return finish();
  });
  assert.ok(kept);
  for (const use of [
    kept.query('SELECT 1'),
    kept.takeLocks([{ table: 'sample.note', ids: [note1] }]),
    kept.attempt(() => Promise.resolve(1)),
  ]) {
    assert.match(String(await refused(use)), /the transaction of this handle is over/);
  }

  // While the end waits for the job, the transaction is there and the handle is not.
  const waits = leased(server, name);
  let given: StepTransaction | undefined;
  const { call, late } = await whileHeld(
    name,
    `identity.job WHERE id = '${waits.job}'`,
    async () => {
      const running = db.inStep(waits.id, waits.token, (tx) => {
        given = tx;
        return finish();
      });
      await waiting(name);
      assert.ok(given);
      return { call: running, late: await refused(add(given, 'after the work')) };
    },
  );
  assert.match(String(late), /the transaction of this handle is over/);
  assert.equal((await call).answer, 'job_done');
  assert.equal(notes('after the work'), 0);
});

test('inStep: two at once for one lease have one effect [ADR-014]', async () => {
  const of = leased(server, name);
  const touch = async (tx: StepTransaction) => {
    await tx.query('UPDATE sample.item SET touched = touched + 1 WHERE id = $1', [item2]);
    return finish();
  };
  const go = Promise.withResolvers<undefined>();
  const begun = Promise.withResolvers<undefined>();
  const first = db.inStep(of.id, of.token, async (tx) => {
    begun.resolve(undefined);
    await go.promise;
    return touch(tx);
  });
  await begun.promise;
  const second = db.inStep(of.id, of.token, touch);
  await waiting(name);
  go.resolve(undefined);
  assert.equal((await first).answer, 'job_done');
  // It waited for the step, which went while it did.
  assert.deepEqual(await second, { answer: 'changed' });
  assert.deepEqual(await db.inStep(of.id, of.token, touch), { answer: 'gone' });
  assert.equal(sql(`SELECT touched FROM sample.item WHERE id = '${item2}'`), '1');
});

test('inStep: steps of two firms on one connection never see each other [FR-P2-001, SR-P2-006, SR-P2-025]', async () => {
  const one = database(1);
  const visit = async (person: string) => {
    const practices = person === adminB ? [b1] : [a1];
    const of = leased(server, name, { person, practices });
    const answer = await one.inStep(of.id, of.token, async (tx) => ({
      value: {
        pid: await pidOf(tx),
        firm: tx.principal.firmId,
        scope: (await tx.query<{ firm: string }>(readers))[0]?.firm,
        firms: await tx.query('SELECT id::text AS id FROM identity.firm'),
        practices: await tx.query('SELECT id::text AS id FROM identity.practice'),
      },
      end: 'finish' as const,
    }));
    assert.ok('value' in answer);
    return answer.value;
  };
  const [first, second, third] = [await visit(billerA), await visit(adminB), await visit(billerA)];
  const ofA = { firm: firmA, scope: firmA, firms: [{ id: firmA }], practices: [{ id: a1 }] };
  const ofB = { firm: firmB, scope: firmB, firms: [{ id: firmB }], practices: [{ id: b1 }] };
  assert.deepEqual(
    [first, second, third],
    [
      { pid: first.pid, ...ofA },
      { pid: first.pid, ...ofB },
      { pid: first.pid, ...ofA },
    ],
  );
  // The token of one firm opens nothing with the step of the other.
  const [a, b] = [leased(server, name), leased(server, name, { person: adminB, practices: [b1] })];
  assert.deepEqual(await one.inStep(a.id, b.token, finish), { answer: 'gone' });
  assert.deepEqual(await one.inStep(b.id, a.token, finish), { answer: 'gone' });
});

test('inStep: what the work does to the token it was started with changes nothing [ADR-014]', async () => {
  const of = leased(server, name);
  const answer = await db.inStep(of.id, of.token, () => {
    of.token.fill(0);
    return finish();
  });
  assert.equal(answer.answer, 'job_done');
});

test('steps: a token is copied when it is given, into memory of its own that is cleared after the call [SR-P2-014, NFR-SEC-09]', async (t) => {
  const real = Buffer.alloc.bind(Buffer);
  const made: Buffer[] = [];
  t.mock.method(Buffer, 'alloc', ((size: number) => {
    const buffer = real(size);
    made.push(buffer);
    return buffer;
  }) as typeof Buffer.alloc);
  /** The copy there is of a token, which must be the only thing in its memory. */
  const copyOf = (token: Buffer): Buffer => {
    const [copy, ...more] = made.filter((buffer) => buffer.equals(token));
    assert.ok(copy && more.length === 0);
    assert.equal(copy.buffer.byteLength, 32);
    assert.notEqual(copy.buffer, Buffer.from('x').buffer);
    return copy;
  };
  const empty = real(32);
  const stop = new Error('the work stops');
  const of = leased(server, name);
  for (const how of ['ends', 'throws'] as const) {
    let copy: Buffer | undefined;
    const call = db.inStep(of.id, of.token, () => {
      copy = copyOf(of.token);
      if (how === 'throws') throw stop;
      return only({ end: 'retry', waitSeconds: 0, counted: false })();
    });
    if (how === 'throws') assert.equal(await refused(call), stop);
    else assert.equal((await call).answer, 'waits');
    assert.ok(copy?.equals(empty), how);
    assert.ok(!of.token.equals(empty), 'what the caller gave is his');
    const again = taken(server, name, of);
    if (again) of.token = again.token;
  }

  // The caller clears what he gave as soon as he has called.
  const givesAndClears = async <T>(call: (token: Buffer) => Promise<T>): Promise<T> => {
    const token = real(32);
    of.token.copy(token);
    const answer = call(token);
    const copy = copyOf(of.token);
    token.fill(0);
    try {
      return await answer;
    } finally {
      assert.ok(copy.equals(empty));
    }
  };
  runOut(server, name, of.id);
  const fresh = taken(server, name, of);
  assert.ok(fresh);
  of.token = fresh.token;
  assert.deepEqual(await givesAndClears((token) => db.extendLeases([{ step: of.id, token }])), [
    { step: of.id, answer: 'extended' },
  ]);
  assert.equal(await givesAndClears((token) => db.stopJob(of.id, token)), 'not_stopped');
  assert.equal(
    (await givesAndClears((token) => db.inStep(of.id, token, finish))).answer,
    'job_done',
  );
  // And when the database refuses.
  const two = [
    { step: of.id, token: of.token },
    { step: of.id, token: Buffer.from('short') },
  ];
  assert.equal(seen(await refused(db.extendLeases(two))), 'defect 22023');
  assert.deepEqual(
    made.filter((buffer) => buffer.equals(of.token)),
    [],
  );
});

test('steps: an identifier that is not written as the database writes it is a defect, and is not sent [ADR-014]', async () => {
  // Nobody is there to be asked.
  const nowhere = database(1, { url: `postgres://${role}@127.0.0.1:1/none` });
  const { id, token } = leased(server, name);
  for (const wrong of [
    id.replaceAll('-', ''),
    // Without any one of its hyphens.
    ...[8, 13, 18, 23].map((at) => id.slice(0, at) + id.slice(at + 1)),
    id.toUpperCase(),
    `{${id}}`,
    ` ${id}`,
    `${id}\n`,
    id.slice(0, 35),
    'no uuid',
    '',
    undefined as unknown as string,
  ]) {
    for (const call of [
      () => nowhere.inStep(wrong, token, () => assert.fail('the work ran')),
      () => nowhere.stopJob(wrong, token),
      () =>
        nowhere.extendLeases([
          { step: id, token },
          { step: wrong, token },
        ]),
    ]) {
      assert.equal(seen(await refused(call())), 'defect null', inspect(wrong));
    }
  }
  assert.equal(seen(await refused(nowhere.stopJob(id, token))), 'gone null');
});

test('inStep: the limit of a work is by default a second above that of the database for the login of a job [LD-199, LD-203, NFR-RES-19]', async (t) => {
  const set = t.mock.method(globalThis, 'setTimeout');
  const timers = (milliseconds: number): number =>
    set.mock.calls.filter((call) => call.arguments[1] === milliseconds).length;
  const of = leased(server, name);
  let limit;
  const ended = await db.inStep(of.id, of.token, async (tx) => {
    [limit] = await tx.query(`SELECT current_setting('transaction_timeout') AS limit`);
    return finish();
  });
  assert.equal(ended.answer, 'job_done');
  assert.deepEqual(limit, { limit: '1min' });
  assert.deepEqual([timers(61_000), timers(16_000)], [1, 0]);
  // Of each of them, and however the address names it.
  try {
    for (const [word, url] of [
      ['job_interactive', pooler.url(name, 'rcm_job_interactive')],
      ['job_bulk', pooler.url(name, 'rcm_job_bulk')],
      ['job_bulk', `${pooler.url(name, 'rcm_application')}?user=rcm_job_bulk`],
    ] as const) {
      sql(`UPDATE queue.step_kind SET role = '${word}' WHERE code = 'sample.kind'`);
      const before = timers(61_000);
      const other = leased(server, name);
      const { answer } = await database(1, { url }).inStep(other.id, other.token, finish);
      assert.deepEqual([answer, timers(61_000) - before], ['job_done', 1], url);
    }
  } finally {
    sql(`UPDATE queue.step_kind SET role = 'job_normal' WHERE code = 'sample.kind'`);
  }
  // What the caller states stands.
  const stated = database(1, { workLimit: 5000 });
  const last = leased(server, name);
  await stated.inStep(last.id, last.token, finish);
  assert.equal(timers(5000), 1);
});

test('inStep: a lock that comes too late and a deadlock are thrown, and nothing is left open [ADR-055, NFR-RES-08]', async () => {
  // The envelope is held for longer than the opener waits; then a row of the work's own.
  const other = database(1, { url: pooler.url(impatient, role) });
  const of = leased(server, impatient);
  const stands = rowsOf(server, impatient, of);
  await whileHeld(impatient, envelope(of), async () => {
    const error = await refused(other.inStep(of.id, of.token, () => assert.fail('the work ran')));
    assert.equal(seen(error), 'lock_timeout 55P03');
  });
  await whileHeld(impatient, `sample.item WHERE id = '${item1}'`, async () => {
    const error = await refused(
      other.inStep(of.id, of.token, async (tx) => {
        await tx.takeLocks([{ table: 'sample.item', ids: [item1] }]);
        return finish();
      }),
    );
    assert.equal(seen(error), 'lock_timeout 55P03');
  });
  // And the job, for which the end waits.
  await whileHeld(impatient, `identity.job WHERE id = '${of.job}'`, async () => {
    assert.equal(seen(await refused(other.inStep(of.id, of.token, finish))), 'lock_timeout 55P03');
  });
  assert.equal(
    server.sql(
      impatient,
      `SELECT count(*) FROM pg_stat_activity
        WHERE datname = '${impatient}' AND state LIKE 'idle in transaction%'`,
    ),
    '0',
  );
  assert.equal(rowsOf(server, impatient, of), stands);

  // Two works that take two rows in opposite orders, past the helper that orders them.
  const steps = [leased(server, name), leased(server, name)];
  const both = steps.map(() => Promise.withResolvers<undefined>());
  const touch = (tx: StepTransaction, id: string): Promise<unknown> =>
    tx.query('UPDATE sample.item SET touched = 0 WHERE id = $1', [id]);
  const ends = await Promise.all(
    steps.map(({ id, token }, at) => {
      const order = at === 0 ? [item1, item2] : [item2, item1];
      return db
        .inStep(id, token, async (tx) => {
          await touch(tx, order[0] ?? '');
          both[at]?.resolve(undefined);
          await Promise.all(both.map(({ promise }) => promise));
          await touch(tx, order[1] ?? '');
          return finish();
        })
        .then(({ answer }) => answer, seen);
    }),
  );
  assert.deepEqual(ends.toSorted(), ['deadlock 40P01', 'job_done']);
});

test('inStep: a lost connection is thrown, and is not the answer that the lease is gone [ADR-041]', async () => {
  const one = database(1);
  const of = leased(server, name);
  const stands = rowsOf(server, name, of);
  const lose = async (tx: StepTransaction): Promise<void> => {
    await add(tx, 'on a connection that is lost');
    const pid = await pidOf(tx);
    sql(`SELECT pg_terminate_backend(${String(pid)})`);
    await ended(pid);
  };
  // Found by the work, and found by the end.
  const inWork = await refused(
    one.inStep(of.id, of.token, async (tx) => {
      await lose(tx);
      await tx.query('SELECT 1');
      return finish();
    }),
  );
  const atEnd = await refused(
    one.inStep(of.id, of.token, async (tx) => {
      await lose(tx);
      return finish();
    }),
  );
  for (const error of [inWork, atEnd]) {
    assert.ok(error instanceof DatabaseError);
    assert.equal(error.kind, 'gone');
  }
  assert.equal(notes('on a connection that is lost'), 0);
  assert.equal(rowsOf(server, name, of), stands);
  assert.equal((await one.inStep(of.id, of.token, finish)).answer, 'job_done');
});

test('inStep: a commit that was not answered is thrown, and the lease says what became of it [ADR-014]', async (t) => {
  const between = await relay(t);
  const on = database(1, { url: between.url });
  for (const [at, kept, next] of [
    // The server kept the step's end; the word of it was lost.
    ['after', 1, { answer: 'gone' }],
    // The server never heard of the commit.
    ['before', 0, { answer: 'job_done', value: null }],
  ] as const) {
    const of = leased(server, name);
    const error = await refused(
      on.inStep(of.id, of.token, async (tx) => {
        await add(tx, `lost ${at}`);
        between.lose(at);
        return finish();
      }),
    );
    assert.ok(error instanceof DatabaseError, at);
    assert.equal(error.kind, 'gone', at);
    assert.deepEqual(await on.inStep(of.id, of.token, finish), next, at);
    assert.equal(notes(`lost ${at}`), kept, at);
  }
});

test(
  'inStep: at the limit the work, its handler and the end are given up, and the lease is as it was [NFR-RES-01]',
  patience,
  async (t) => {
    const one = database(1, { workLimit: limit });
    const time = limitByHand(t);
    const of = leased(server, name, { failures: 2 });
    const stands = rowsOf(server, name, of);
    const last = { value: null, end: 'retry', waitSeconds: 0, counted: true } as const;

    // The work, which goes on later and finds its handle over.
    const gate = Promise.withResolvers<undefined>();
    const wrote = Promise.withResolvers<unknown>();
    let pid = 0;
    const late = await refused(
      one.inStep(of.id, of.token, async (tx) => {
        pid = await pidOf(tx);
        await add(tx, 'before the limit');
        setImmediate(time.comes);
        await gate.promise;
        wrote.resolve(await refused(add(tx, 'after the limit')));
        return finish();
      }),
    );
    assert.equal(seen(late), 'timeout null');
    await ended(pid);
    gate.resolve(undefined);
    assert.match(String(await wrote.promise), /the transaction of this handle is over/);
    assert.equal(rowsOf(server, name, of), stands);

    // The handler, after which nothing is sent either.
    const door = Promise.withResolvers<undefined>();
    const inHandler = await refused(
      one.inStep(
        of.id,
        of.token,
        () => Promise.resolve(last),
        async (tx) => {
          pid = await pidOf(tx);
          setImmediate(time.comes);
          await door.promise;
        },
      ),
    );
    assert.equal(seen(inHandler), 'timeout null');
    door.resolve(undefined);
    await ended(pid);
    assert.equal(rowsOf(server, name, of), stands);

    // An end that waits for the job.
    await whileHeld(name, `identity.job WHERE id = '${of.job}'`, async () => {
      const call = refused(
        one.inStep(of.id, of.token, async (tx) => {
          pid = await pidOf(tx);
          return finish();
        }),
      );
      await waiting(name);
      time.comes();
      assert.equal(seen(await call), 'timeout null');
    });
    await ended(pid);
    assert.equal(rowsOf(server, name, of), stands);

    // The pool serves on, and the limit is taken away before the commit.
    assert.equal(time.isSet(), false);
    const cleared = t.mock.method(globalThis, 'clearTimeout');
    assert.equal((await one.inStep(of.id, of.token, finish)).answer, 'job_done');
    assert.ok(cleared.mock.callCount() > 0);
    assert.equal(notes('before the limit') + notes('after the limit'), 0);
    assert.deepEqual(await complaints(), []);
  },
);

test('steps: a token is sent as a value, and is in no text, no error and no line [SR-P2-014, NFR-SEC-09]', async (t) => {
  const written: string[] = [];
  // eslint-disable-next-line rcm/log-calls -- nothing is written: it listens to what is
  for (const stream of [process.stdout, process.stderr]) {
    const real = stream.write.bind(stream);
    t.mock.method(stream, 'write', ((chunk: string | Uint8Array) => {
      written.push(Buffer.from(chunk as string).toString('latin1'));
      return real(chunk);
    }) as typeof stream.write);
  }
  const between = await relay(t);
  const on = database(1, { url: between.url });
  const of = leased(server, name, { failures: 2 });
  const lease = [{ step: of.id, token: of.token }];
  const forms = formsOf(of.token);
  const holds = (text: string): string[] =>
    forms.filter((form) => text.toLowerCase().includes(form.toLowerCase()));

  // What the server shows of a statement while it runs.
  const shown = (): string =>
    server.sql(
      'postgres',
      `SELECT string_agg(query, E'\\n') FROM pg_stat_activity WHERE datname = '${name}' AND usename = '${role}'`,
    );
  const running = await whileHeld(name, envelope(of), async () => {
    const call = on.inStep(of.id, of.token, () => Promise.reject(new Error('the work stops')));
    const error = refused(call);
    await waiting(name);
    return { error, text: shown() };
  });
  assert.match(running.text, /scope_begin_step\(\$1, \$2\)/);
  assert.deepEqual(holds(running.text), []);

  const errors = [
    await running.error,
    await refused(on.inStep(of.id, of.token, () => assert.fail('the work stops'))),
    await refused(
      on.inStep(of.id, of.token, async (tx) => {
        await tx.query('SELECT $1::bytea::text::uuid', [of.token]);
        return finish();
      }),
    ),
    await refused(on.inStep('no uuid', of.token, finish)),
    await refused(on.stopJob('no uuid', of.token)),
    await refused(on.extendLeases([{ step: 'no uuid', token: of.token }])),
    await refused(on.extendLeases([{ step: of.id, token: Buffer.concat([of.token, of.token]) }])),
    await refused(
      on.inStep(of.id, of.token, () => {
        between.lose('before');
        return finish();
      }),
    ),
  ];
  for (const error of errors) {
    assert.ok(error instanceof Error);
    const said = inspect(error, { depth: 9, showHidden: true });
    assert.deepEqual(holds(`${said}\n${JSON.stringify(error)}\n${error.stack ?? ''}`), []);
  }
  // Every statement of the package, each at least once.
  assert.deepEqual(await on.extendLeases(lease), [{ step: of.id, answer: 'extended' }]);
  assert.equal(await on.stopJob(of.id, of.token), 'not_stopped');
  const end = { end: 'retry', waitSeconds: 0, counted: true } as const;
  assert.equal((await on.inStep(of.id, of.token, only(end))).answer, 'failed');
  const other = leased(server, name);
  await on.inStep(other.id, other.token, finish);
  const texts = between.texts();
  for (const statement of [
    ...['scope_begin_step', 'step_finish', 'step_retry', 'step_fail', 'job_stop', 'extend'],
  ]) {
    assert.ok(
      texts.some((text) => text.includes(statement)),
      statement,
    );
  }
  assert.deepEqual(holds(texts.join('\n')), []);
  // The look at what was sent does see it where it is: among the values.
  assert.ok(between.sent().includes(of.token));
  assert.deepEqual(holds(pooler.log()), []);
  assert.deepEqual(holds(written.join('')), []);
});

test('extendLeases: each lease has its answer, in the order they were given [ADR-014]', async () => {
  const one = database(1);
  const [alive, held, over, lost, late] = [1, 2, 3, 4, 5].map(() => leased(server, name));
  assert.ok(alive && held && over && lost && late);
  jobIs(over, 'done');
  runOut(server, name, lost.id);
  assert.ok(taken(server, name, lost));
  // Run out, and still the holder's until somebody takes it.
  runOut(server, name, late.id);
  const given = [late, over, held, lost, alive];
  const leases = given.map(({ id, token }) => ({ step: id, token }));
  await whileHeld(name, envelope(held), async () => {
    assert.deepEqual(await one.extendLeases(leases), [
      { step: late.id, answer: 'extended' },
      { step: over.id, answer: 'ended' },
      { step: held.id, answer: 'held' },
      { step: lost.id, answer: 'gone' },
      { step: alive.id, answer: 'extended' },
    ]);
  });
  assert.equal(
    sql(
      `SELECT lease_until > now() + interval '30 seconds' FROM queue.step WHERE id = '${late.id}'`,
    ),
    't',
  );
  // One step twice, by a token that is not its own and by its own.
  const twice = [
    { step: alive.id, token: lost.token },
    { step: alive.id, token: alive.token },
  ];
  const before = logins();
  assert.deepEqual(await one.extendLeases(twice), [
    { step: alive.id, answer: 'gone' },
    { step: alive.id, answer: 'extended' },
  ]);
  assert.equal(logins(), before, 'the connection was kept');

  // None at all asks nobody: here nobody is there to be asked.
  const nowhere = database(1, { url: `postgres://${role}@127.0.0.1:1/none` });
  assert.deepEqual(await nowhere.extendLeases([]), []);
  const many = (count: number) => Array.from({ length: count }, () => twice[1] ?? assert.fail());
  assert.equal(seen(await refused(nowhere.extendLeases(many(201)))), 'defect null');
  assert.equal((await one.extendLeases(many(200))).length, 200);
  // One that is no token among those that are: the database refuses the whole call and
  // extends none. That connection is ended, and the pool makes another.
  const short = { step: held.id, token: held.token.subarray(1) };
  const until = sql(`SELECT lease_until FROM queue.step WHERE id = '${alive.id}'`);
  const mixed = [{ step: alive.id, token: alive.token }, short];
  assert.equal(seen(await refused(one.extendLeases(mixed))), 'defect 22023');
  assert.equal(sql(`SELECT lease_until FROM queue.step WHERE id = '${alive.id}'`), until);
  assert.equal((await one.extendLeases(many(1)))[0]?.answer, 'extended');
  assert.equal(logins(), before + 1);
});

test('stopJob: the job of a step that opens no more is stopped, and each answer is told [ADR-014, SR-P2-038]', async () => {
  const one = database(1);
  const [step, other] = queued(server, name, { count: 2 });
  assert.ok(step && other);
  const of = taken(server, name, step);
  assert.ok(of);
  const stands = rowsOf(server, name, of);
  assert.equal(await one.stopJob(of.id, of.token), 'not_stopped');
  assert.equal(await one.stopJob(of.id, leased(server, name).token), 'gone');
  assert.equal(rowsOf(server, name, of), stands);
  personIs(billerA, 'suspended');
  try {
    assert.deepEqual(await one.inStep(of.id, of.token, finish), { answer: 'person_stopped' });
    assert.equal(await one.stopJob(of.id, of.token), 'stopped');
  } finally {
    personIs(billerA, 'active');
  }
  assert.deepEqual([stepState(of), stepState(other), jobState(of)], ['', '', 'stopped']);
  assert.equal(await one.stopJob(of.id, of.token), 'gone');
  const late = leased(server, name);
  jobIs(late, 'failed');
  assert.equal(await one.stopJob(late.id, late.token), 'removed');
  assert.deepEqual([stepState(late), jobState(late)], ['', 'failed']);
  assert.deepEqual(await complaints(), []);
});
