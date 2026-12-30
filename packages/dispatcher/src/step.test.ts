import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { defineAction, rows, type Operation } from '@rcm/catalogue';
import {
  DatabaseError,
  openDatabase,
  Refused,
  type DatabaseOptions,
  type StepDatabase,
} from '@rcm/data';
import { createLogger } from '@rcm/logger';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import * as z from 'zod';
import {
  dispatcher,
  RefusedWith,
  unrecordedTo,
  type HandlerContext,
  type StepCall,
  type StepOutcome,
} from './index.ts';
import { lossy } from './test-support/lossy.ts';
import { a1, fixture, noNote, people, tokenOf } from './test-support/product.ts';
import { registryWith } from './test-support/samples.ts';
import {
  formsOf,
  jobLogin,
  leased,
  newFirm,
  noteCount,
  noteRun,
  runNote,
  stepFixture,
  stepInput,
  stepKind,
  taken,
  type StepInput,
  type Taken,
} from './test-support/steps.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
let db: StepDatabase;
/** Every database this file opened, to close them at the end. */
const opened: StepDatabase[] = [];
after(async () => {
  await Promise.all(opened.map((database) => database.end()));
  server.stop();
});
/** Every line that any run of this file wrote, and every token that a step had. */
const lines: string[] = [];
const tokens: Buffer[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

const ran = defineAction({ code: 'note.ran', class: 'change', detailKeys: [] });
const seen = defineAction({ code: 'note.looked_at', class: 'view', detailKeys: [] });

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    // Long, so that no test depends on how fast a busy machine comes to its end.
    `${fixture}${stepFixture}
     ALTER ROLE ${jobLogin} IN DATABASE ${name} SET lock_timeout = '20s';`,
  );
  await bringRows(server, name, rows(registryWith([ran], noteRun)));
  await bringRows(server, name, {
    ...rows(registryWith([ran], noteRun)),
    actions: rows(registryWith([seen], { ...noteCount, audit: { action: seen.code } })).actions,
  });
  sql(stepKind);
  pooler = await productPooler(server);
  db = database();
});
function database(more: Partial<DatabaseOptions> = {}): StepDatabase {
  const made = openDatabase({
    connectionString: pooler.url(name, jobLogin),
    tables: [...tables, { name: 'sample.note', lockPlace: { place: 3, within: 0 } }],
    connections: 2,
    onUnrecorded: unrecordedTo(logger),
    ...more,
  });
  opened.push(made);
  return made;
}
/** A database for the staff, who start the jobs. */
const ofStaff = (): StepDatabase =>
  database({ connectionString: pooler.url(name, 'rcm_application') });

const sql = (text: string): string => server.sql(name, text);

/** The functions of a step that a dispatcher called, in their order. */
type Called = 'actStep' | 'inStep' | 'stopJob';
/** A database for a dispatcher. What stands in `instead` is done for that call of a function. */
function watched(
  on: StepDatabase,
  instead: { [Name in Called]?: readonly StepDatabase[Name][] } = {},
): { on: StepDatabase; calls: Called[] } {
  const calls: Called[] = [];
  const asked = <Name extends Called>(called: Name): StepDatabase[Name] => {
    const turn = calls.filter((one) => one === called).length;
    calls.push(called);
    return instead[called]?.[turn] ?? on[called];
  };
  return {
    calls,
    on: {
      ...on,
      act: () => assert.fail('a step opens no session'),
      inScope: () => assert.fail('a step opens no session'),
      actStep: (...given) => asked('actStep')(...given),
      inStep: (...given) => asked('inStep')(...given),
      stopJob: (...given) => asked('stopJob')(...given),
    },
  };
}

type Change = Partial<Record<Exclude<keyof Operation, 'handler'>, unknown>>;
interface Sample {
  run: (of: Pick<Taken, 'step' | 'token'>) => Promise<StepOutcome>;
  /** How often the handler ran. */
  ran: () => number;
  calls: Called[];
  /** The lines the last run wrote. */
  said: () => Record<string, unknown>[];
}
/** A dispatcher of one operation, which is that of the steps of this file, changed or not. */
function sample(
  handler: (input: StepInput, context: HandlerContext) => unknown = noteRun.handler,
  change: Change = {},
  {
    on = db,
    instead,
    random = () => 0.5,
    base = noteRun,
  }: {
    on?: StepDatabase;
    instead?: Parameters<typeof watched>[1];
    random?: () => number;
    base?: typeof noteRun | typeof noteCount;
  } = {},
): Sample {
  let runs = 0;
  const entry = {
    ...base,
    ...change,
    handler: (input: StepInput, context: HandlerContext) => {
      runs += 1;
      return handler(input, context);
    },
  };
  const audit = entry.audit as Operation['audit'];
  const actions = 'action' in audit ? [audit.action === seen.code ? seen : ran] : [];
  const { on: database, calls } = watched(on, instead);
  const { dispatchStep } = dispatcher({
    registry: registryWith(actions, entry),
    database,
    logger,
    random,
  });
  let from = 0;
  return {
    run: (of) => {
      from = lines.length;
      tokens.push(Buffer.from(of.token));
      return dispatchStep({ step: of.step, token: of.token });
    },
    ran: () => runs,
    calls,
    said: () => lines.slice(from).map(shortOf),
  };
}

/** A line without what every line has, and an error of it as its class alone. */
function shortOf(line: string): Record<string, unknown> {
  const { time, service, build, error, ...rest } = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual([typeof time, service, build], ['string', 'test', 'dev']);
  return error === undefined ? rest : { ...rest, error: (error as { class: string }).class };
}

/** The outcomes of the events of a job, oldest first, each with the practice it names. */
const eventsOf = ({ job }: Taken): { outcome: string; practice: string | null }[] =>
  JSON.parse(
    sql(`SELECT coalesce(json_agg(json_build_object('outcome', outcome, 'practice', practice_id)
                                  ORDER BY id), '[]')
           FROM audit.event WHERE job_id = '${job}'`),
  ) as { outcome: string; practice: string | null }[];
const outcomesOf = (of: Taken): string[] => eventsOf(of).map(({ outcome }) => outcome);
const allEvents = (): string => sql('SELECT count(*) FROM audit.event');
/** The state and the failures of a step, whether it is leased, and the state of its job. */
const stands = ({ step, job }: Taken): string =>
  sql(
    `SELECT concat_ws(' ',
              (SELECT concat_ws(' ', state, failures, CASE WHEN lease_hash IS NULL THEN 'free' ELSE 'leased' END)
                 FROM queue.step WHERE id = '${step}'), 'of', state)
       FROM identity.job WHERE id = '${job}'`,
  );
const notesOf = (practice: string): number =>
  Number(sql(`SELECT count(*) FROM sample.note WHERE practice_id = '${practice}'`));
const now = (): string => sql('SELECT clock_timestamp()');
/** Whether the step waits for so many seconds, counted from between `since` and now. */
const waitsFor = ({ step }: Taken, seconds: number, since: string): boolean =>
  sql(`SELECT due_at BETWEEN '${since}'::timestamptz + interval '${String(seconds)} seconds'
                         AND clock_timestamp() + interval '${String(seconds)} seconds'
         FROM queue.step WHERE id = '${step}'`) === 't';

/** A handler that writes its note and then does this. */
const afterwards =
  (then: (context: HandlerContext) => unknown) =>
  async (input: StepInput, context: HandlerContext): Promise<unknown> => {
    await runNote(input, context);
    return then(context);
  };
const throwing = (error: unknown) => (): never => {
  throw error;
};
const never = throwing(new Error('the handler ran'));
/** What a step that waits for its next try answers, and how it stands. */
const failedOnce = { outcome: 'waits', because: 'failed' };
const waitsCounted = 'ready 1 free of running';
const hasFailed = 'failed 3 free of failed';

test('dispatchStep: what is left for after the commit runs when the step ends as done, and else not [ADR-006, ADR-014]', async () => {
  // Each of a firm of its own: a practice takes this note once.
  const next = () => leased(server, name, newFirm(server, name));
  const of = next();
  const ran: string[] = [];
  const later = async (context: HandlerContext): Promise<{ id: string }> => {
    context.afterCommit(() => {
      ran.push(stands(of));
      return Promise.resolve();
    });
    await context.audit();
    return { id: of.step };
  };
  assert.deepEqual(await sample(afterwards(later)).run(of), { outcome: 'job_done' });
  assert.deepEqual(ran, [stands(of)]);
  for (const [error, outcome] of [
    [new RefusedWith('conflict'), { outcome: 'failed', because: 'refused' }],
    [new Error('invented'), failedOnce],
  ] as const) {
    const undone = sample(
      afterwards(async (context) => {
        await later(context);
        throw error;
      }),
    );
    assert.deepEqual(await undone.run(next()), outcome);
  }
  // The work was done, and then its end does not stand: its transaction is undone.
  const invented = new Error('invented');
  const lost: StepDatabase['actStep'] = async (step, token, act, work) => {
    await assert.rejects(
      db.actStep(step, token, act, async (tx) => {
        await work(tx);
        throw invented;
      }),
      (error) => error === invented,
    );
    return { answer: 'gone' };
  };
  const late = sample(afterwards(later), {}, { instead: { actStep: [lost] } });
  assert.deepEqual(await late.run(next()), { outcome: 'gone' });
  assert.deepEqual([late.ran(), ran.length], [1, 1]);
});

/** One statement of a login through the pooler, in a transaction of its own, and what it gives. */
const asLogin = (login: string, text: string): string =>
  server.script(name, login, `${text} \\bind \\g`, true);

test('dispatchStep: a job goes from the person who opens it to its end through the logins of its parts [ADR-003, ADR-014, FR-P3-004, LD-203]', async () => {
  // Through the pooler each session is of the login whose pool it is of, and of no other: the
  // opener of a step goes by that.
  for (const login of ['rcm_application', 'rcm_queue', jobLogin]) {
    assert.equal(asLogin(login, 'SELECT session_user, current_user'), `${login}|${login}`);
  }
  // The person opens a job with its first step and queues one more: the application.
  const step = { kind: 'sample.kind', subject: ['practice', a1], priority: 5 };
  const opening = await ofStaff().inScope(tokenOf('worker'), async ({ query }) => {
    const [made] = await query<{ answer: string; job: string }>(
      `SELECT * FROM queue.job_open('sample.note_run', false, $1, $2, $3, $4, pg_catalog.now(), $5)`,
      [[a1], step.kind, ...step.subject, step.priority],
    );
    assert.ok(made);
    const queued = await query<{ answer: string }>(
      `SELECT * FROM queue.enqueue($1, $2, $3, $4, pg_catalog.now() - interval '1 second', $5) AS answer`,
      [made.job, step.kind, ...step.subject, step.priority],
    );
    return { ...made, queued };
  });
  assert.ok(opening.opened);
  const { answer, job, queued } = opening.value;
  assert.deepEqual([answer, queued], ['opened', [{ answer: 'queued' }]]);
  // The taker hands both out, in a transaction of its own.
  const handed = asLogin(
    'rcm_queue',
    `SELECT t.id || ' ' || t.kind || ' ' || encode(t.token, 'hex')
       FROM queue.take('normal', 'none', '{sample.kind}', 100, 1000) AS t WHERE t.job = '${job}'`,
  );
  const [first, second, ...more] = handed.split('\n').map((line) => {
    const [id = '', kind, token = ''] = line.split(' ');
    assert.equal(kind, step.kind);
    return { id, token: Buffer.from(token, 'hex') };
  });
  assert.ok(first && second);
  assert.deepEqual(more, []);
  tokens.push(Buffer.from(first.token));
  const ofJob = { step: first.id, job, token: first.token };
  const notesBefore = notesOf(a1);

  // The login of the application holds a token here, and nothing to open the step with.
  const stands = `SELECT to_jsonb(s) FROM queue.step AS s WHERE id = '${first.id}'`;
  const stood = sql(stands);
  await assert.rejects(ofStaff().inStep(first.id, first.token, never), { code: '42501' });
  assert.equal(sql(stands), stood);

  // One step by the data package alone, and the other by the dispatcher.
  const ran = await db.actStep(
    first.id,
    first.token,
    { action: 'note.ran' },
    async ({ query, audit, principal }) => {
      assert.deepEqual([principal.jobId, principal.subject], [job, { kind: 'practice', id: a1 }]);
      await query(
        `INSERT INTO sample.note (id, firm_id, practice_id, body)
         VALUES (pg_catalog.uuidv7(), $1, $2, 'a note of the first step')`,
        [principal.firmId, a1],
      );
      await audit({ practice: a1 });
      return { value: 'ran', end: 'finish' };
    },
  );
  assert.deepEqual(ran, { answer: 'finished', value: 'ran' });
  const runs = sample(async (input, context) => {
    const row = await runNote(input, context, 'a note of the second step');
    await context.audit({ practice: a1 });
    return row;
  });
  assert.deepEqual(await runs.run({ step: second.id, token: second.token }), {
    outcome: 'job_done',
  });
  assert.equal(notesOf(a1), notesBefore + 2);
  assert.deepEqual(eventsOf(ofJob), [
    { outcome: 'done', practice: a1 },
    { outcome: 'done', practice: a1 },
  ]);

  // The taker settles, and finds nothing of this job to end: it is done.
  const state = (): string => sql(`SELECT state FROM identity.job WHERE id = '${job}'`);
  assert.equal(state(), 'done');
  assert.match(asLogin('rcm_queue', 'SELECT queue.sweep(100)'), /^\d+$/);
  assert.match(asLogin('rcm_queue', 'SELECT queue.job_settle(100)'), /^\d+$/);
  assert.equal(state(), 'done');
  assert.equal(sql(`SELECT count(*) FROM queue.step WHERE job_id = '${job}'`), '0');
});

test('dispatchStep: a step runs the operation that its job names, and its effect, its event and its end are kept together [ADR-006, ADR-014, FR-P3-004, LD-201]', async () => {
  const firm = newFirm(server, name);
  const of = leased(server, name, firm, { count: 2 });
  let given: unknown;
  let context: HandlerContext | undefined;
  const runs = sample(async (input, its) => {
    given = input;
    context = its;
    await its.attempt((inner) => {
      assert.equal(inner.step, its.step);
      assert.equal(inner.principal, its.principal);
      return Promise.resolve();
    });
    const row = await noteRun.handler(input, its);
    assert.equal(allEvents(), before, 'nothing is seen outside before the end');
    return row;
  });
  const before = allEvents();
  assert.deepEqual(await runs.run(of), { outcome: 'finished' });
  assert.deepEqual([runs.ran(), runs.calls, runs.said()], [1, ['actStep'], []]);
  assert.deepEqual(given, { subject: { kind: 'practice', id: firm.practice } });
  assert.equal(notesOf(firm.practice), 1);
  assert.deepEqual(eventsOf(of), [{ outcome: 'done', practice: firm.practice }]);
  assert.equal(stands(of), 'of running');

  // The step in the place of a session, and of the person what both callers have.
  assert.ok(context);
  assert.deepEqual(Object.keys(context).sort(), [
    ...['afterCommit', 'attempt', 'audit', 'made', 'principal', 'query', 'step', 'takeLocks'],
  ]);
  assert.deepEqual(context.step, {
    stepId: of.step,
    jobId: of.job,
    kind: 'sample.kind',
    subject: { kind: 'practice', id: firm.practice },
    purpose: 'sample.note_run',
  });
  assert.deepEqual(context.principal, {
    accountId: firm.person,
    firmId: firm.firm,
    firmState: 'active',
    restrictedAdministration: false,
    everyPractice: false,
    practices: [firm.practice],
    permissions: [
      { name: 'sample.note.add', mark: 'assigned' },
      { name: 'sample.note.read', mark: 'assigned' },
    ],
  });
  for (const held of [
    ...[context, context.step, context.step.subject, context.principal],
    ...[context.principal.practices, context.principal.permissions],
    ...context.principal.permissions,
  ]) {
    assert.ok(Object.isFrozen(held));
  }
  // It is over with its transaction, and declares nothing that a key would give back.
  await assert.rejects(context.query('SELECT 1'), /of this handle is over/);
  assert.throws(() => context?.made({}), /has no key/);

  // An act of the system is a step's as any other.
  const last = sample(undefined, { kind: 'system' });
  const [other] = sql(`SELECT id FROM queue.step WHERE job_id = '${of.job}'`).split('\n');
  sql(
    `UPDATE queue.step SET lease_until = now() - interval '1 second' WHERE id = '${other ?? ''}'`,
  );
  sql(`UPDATE sample.note SET body = 'an earlier one' WHERE practice_id = '${firm.practice}'`);
  assert.deepEqual(await last.run(taken(server, name, of.job)), { outcome: 'job_done' });
  assert.deepEqual([outcomesOf(of), stands(of)], [['done', 'done'], 'of done']);
});

test('dispatchStep: an event names the roles of the person of the job as they are at its moment [FR-P3-003, FR-P3-163, LD-219]', async () => {
  const firm = newFirm(server, name);
  sql(`INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm') ON CONFLICT DO NOTHING;
       INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       VALUES ('${firm.firm}', '${firm.person}', 'firm_user', 'biller', 'firm', 'in_force')`);
  const of = leased(server, name, firm, { count: 2 });
  const runs = sample(async (input, context) => {
    const row = await runNote(input, context, `the note ${String(runs.ran())}`);
    await context.audit();
    return row;
  });
  assert.deepEqual(await runs.run(of), { outcome: 'finished' });
  sql(`UPDATE identity.role_grant SET state = 'ended', ended_at = now()
        WHERE account_id = '${firm.person}' AND role_code = 'biller';
       UPDATE queue.step SET lease_until = now() - interval '1 second' WHERE job_id = '${of.job}'`);
  const next = taken(server, name, of.job);
  assert.deepEqual(await runs.run(next), { outcome: 'job_done' });
  assert.deepEqual(
    JSON.parse(
      sql(`SELECT json_agg(actor_roles ORDER BY id) FROM audit.event WHERE job_id = '${of.job}'`),
    ),
    [['biller', 'note_keeper'], ['note_keeper']],
  );
});

test('dispatchStep: a read runs, and leaves an event only when it declares one [ADR-006, LD-201]', async () => {
  const firm = newFirm(server, name);
  // A read that writes keeps nothing of it: its entry says that it changes nothing.
  const plain = leased(server, name, firm);
  const reads = sample(
    async (input, context) => {
      assert.throws(() => context.audit(), /declares no audit action/);
      await runNote(input, context);
      return { count: 1 };
    },
    {},
    { base: noteCount },
  );
  assert.deepEqual(await reads.run(plain), { outcome: 'job_done' });
  assert.deepEqual([reads.ran(), eventsOf(plain), stands(plain)], [1, [], 'of done']);
  assert.equal(notesOf(firm.practice), 0);

  const shown = leased(server, name, firm);
  const views = sample(
    async (input, context) => {
      await context.audit({ practice: input.subject.id });
      return noteCount.handler(input, context);
    },
    { audit: { action: seen.code } },
    { base: noteCount },
  );
  assert.deepEqual(await views.run(shown), { outcome: 'job_done' });
  assert.deepEqual(eventsOf(shown), [{ outcome: 'done', practice: firm.practice }]);

  // Refused or failed, it leaves none either, and at its last failure neither.
  for (const [error, failures, outcome, state] of [
    [new RefusedWith('not_found'), 0, { outcome: 'failed', because: 'refused' }, hasFailed],
    [new Error('it fails'), 0, failedOnce, waitsCounted],
    [new Error('it fails'), 2, { outcome: 'failed', because: 'used_up' }, hasFailed],
  ] as const) {
    const of = leased(server, name, firm, { failures });
    const fails = sample(afterwards(throwing(error)), {}, { base: noteCount });
    assert.deepEqual(await fails.run(of), outcome);
    assert.deepEqual([eventsOf(of), stands(of), notesOf(firm.practice)], [[], state, 0]);
  }
});

test('dispatchStep: a handler is told by its context whether a session or a step calls it [ADR-006, LD-201]', async () => {
  const contexts: HandlerContext[] = [];
  const base = {
    ...noteCount,
    callers: ['session', 'job'],
    handler: (input: StepInput, context: HandlerContext) => {
      contexts.push(context);
      return noteCount.handler(input, context);
    },
  };
  const registry = registryWith([], base);
  const all = dispatcher({ registry, database: db, logger });
  const ofSessions = dispatcher({ registry, database: ofStaff(), logger });
  const call = {
    name: base.name,
    caller: 'session' as const,
    token: tokenOf('worker'),
    input: { subject: { kind: 'practice', id: a1 } },
  };
  const answer = await ofSessions.dispatch(call);
  assert.equal(answer.answer, 'ok');
  const of = leased(server, name, newFirm(server, name));
  assert.deepEqual(await all.dispatchStep(of), { outcome: 'job_done' });
  const [ofSession, ofStep] = contexts;
  assert.ok(ofSession && ofStep);
  assert.deepEqual(
    contexts.map((context) => ['session' in context, 'step' in context]),
    [
      [true, false],
      [false, true],
    ],
  );
  assert.equal(ofSession.session?.sessionId, people.worker.session);
  assert.deepEqual(Object.keys(ofSession.principal).sort(), Object.keys(ofStep.principal).sort());

  // Where the database runs no steps the dispatcher does not either.
  const { act, inScope, reach, reachable, end } = db;
  const plain = dispatcher({
    registry,
    database: { act, inScope, reach, reachable, end },
    logger,
  });
  assert.deepEqual(Object.keys(plain), ['dispatch']);
});

test('dispatchStep: a purpose that is no operation fails the step, and leaves no event [ADR-006, LD-201]', async () => {
  const firm = newFirm(server, name);
  for (const purpose of ['sample.gone', 'sample.note_ru', 'sample.note_run.x', 'to.string']) {
    const of = leased(server, name, firm, { purpose });
    const runs = sample(never);
    assert.deepEqual(await runs.run(of), { outcome: 'failed', because: 'no_operation' });
    assert.deepEqual([eventsOf(of), stands(of)], [[], hasFailed], purpose);
    assert.deepEqual([runs.ran(), runs.calls], [0, ['actStep']]);
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'warn', code: 'operation.refused', op: purpose, job: of.job },
        ...{ answer: 'not_found', reason: 'unknown_operation' },
      },
    ]);
  }
});

test('dispatchStep: a step does nothing that its person may not do now [FR-P2-020, FR-P2-068, LD-201]', async () => {
  const firm = newFirm(server, name);
  const elsewhere = newFirm(server, name);
  const practice = (id: string) => ({ subject: { kind: 'practice', id } });
  // For a session alone, which a change could not say of a key of steps.
  const forOthers: Change = {
    ...{ kind: 'read', callers: ['session'], idempotency: 'none', audit: { action: seen.code } },
  };
  for (const [reason, answer, whose, named, change, wanted] of [
    ['caller', 'not_found', firm, null, forOthers, {}],
    ['permission', 'refused', firm, firm.practice, { permission: 'sample.note.other' }, {}],
    ['scope', 'not_found', firm, null, {}, practice(firm.other)],
    ['scope', 'not_found', firm, null, {}, practice(elsewhere.practice)],
  ] as const) {
    const of = leased(server, name, whose, wanted);
    const runs = sample(never, change);
    assert.deepEqual(await runs.run(of), { outcome: 'failed', because: 'refused' }, reason);
    // Of a practice that is outside the job the event says only that it was refused.
    assert.deepEqual(eventsOf(of), [{ outcome: 'refused', practice: named }], reason);
    assert.deepEqual([runs.ran(), runs.calls, stands(of)], [0, ['actStep'], hasFailed]);
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'warn', code: 'operation.refused', op: 'sample.note_run', job: of.job },
        ...{ answer, reason },
      },
    ]);
  }

  // Of the rights the person has when the step runs, and not when it was queued.
  const of = leased(server, name, firm);
  sql(`DELETE FROM identity.role_grant WHERE account_id = '${firm.person}'`);
  const late = sample(never);
  assert.deepEqual(await late.run(of), { outcome: 'failed', because: 'refused' });
  assert.deepEqual([late.ran(), outcomesOf(of)], [0, ['refused']]);
});

test('dispatchStep: a refused or failed step on the firm names its record [FR-P3-003, FR-P3-040, LD-220]', async () => {
  const firm = newFirm(server, name);
  const target = () => ({ firm: true, records: [{ type: 'account', id: firm.person }] });
  const told = ({ job }: Taken): string =>
    sql(`SELECT string_agg(concat_ws(' ', e.outcome, coalesce(e.practice_id::text, 'none'), e.record_type, r.subject_id), ',' ORDER BY e.id)
           FROM audit.event e
           LEFT JOIN audit.identity_record r
             ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
          WHERE e.job_id = '${job}'`);
  // The permission reaches the practices alone.
  const refused = leased(server, name, firm);
  const runsNot = sample(never, { target });
  assert.deepEqual(await runsNot.run(refused), { outcome: 'failed', because: 'refused' });
  assert.deepEqual([runsNot.ran(), told(refused)], [0, `refused none account ${firm.person}`]);

  sql(`UPDATE identity.role_permission SET scope_mark = 'firm'`);
  try {
    const failed = leased(server, name, firm);
    const runs = sample(throwing(new Error('of the handler')), { target });
    assert.deepEqual(await runs.run(failed), failedOnce);
    assert.deepEqual([runs.ran(), told(failed)], [1, `failed none account ${firm.person}`]);
  } finally {
    sql(`UPDATE identity.role_permission SET scope_mark = 'assigned'`);
  }
});

test('dispatchStep: a target whose event the trail refuses is told, and the step keeps its lease [FR-P3-040, LD-220]', async () => {
  // A known gap: neither transaction of the step is kept, so nothing counts the failure or ends
  // the step before its lease runs out. No operation of the product names such a target.
  const firm = newFirm(server, name);
  const of = leased(server, name, firm);
  // A part always names its practice.
  const target = () => ({ firm: true, records: [{ type: 'part', id: firm.person }] });
  const runs = sample(never, { target });
  assert.deepEqual(await runs.run(of), { outcome: 'unknown' });
  assert.deepEqual([runs.ran(), runs.calls], [0, ['actStep', 'actStep']]);
  assert.deepEqual([eventsOf(of), stands(of)], [[], 'ready 0 leased of queued']);
  const line = {
    ...{ level: 'error', code: 'operation.failed', op: 'sample.note_run', job: of.job },
    ...{ answer: 'conflict', error: 'DatabaseError' },
  };
  assert.deepEqual(runs.said(), [line, line]);
});

test('dispatchStep: a step of a suspended firm waits, uncounted and without an event [ADR-014, LD-201]', async () => {
  const runsFor = { outcome: 'waits', because: 'firm_state' };
  const suspended = newFirm(server, name, { state: 'suspended_contract' });
  const firm = newFirm(server, name);
  for (const [whose, handler, times] of [
    [suspended, never, 0],
    // The handler can say so too, and then what it wrote and its event are undone.
    [
      firm,
      afterwards(async ({ audit }) => {
        await audit();
        throw new RefusedWith('firm_state');
      }),
      1,
    ],
  ] as const) {
    // At its last failure, which this is not.
    const of = leased(server, name, whose, { failures: 2 });
    const since = now();
    const runs = sample(handler);
    assert.deepEqual(await runs.run(of), runsFor);
    assert.deepEqual([runs.ran(), runs.calls], [times, ['actStep']]);
    assert.deepEqual([eventsOf(of), stands(of)], [[], 'ready 2 free of running']);
    assert.ok(waitsFor(of, 900, since));
    assert.equal(notesOf(whose.practice), 0);
  }
  // An operation that runs in that state does.
  const of = leased(server, name, suspended);
  const runs = sample(undefined, { runsIn: ['active', 'suspended_contract'] });
  assert.deepEqual(await runs.run(of), { outcome: 'job_done' });
});

test('dispatchStep: a subject that the operation does not take fails the step [ADR-006, LD-201]', async () => {
  const firm = newFirm(server, name);
  for (const [change, subject] of [
    [{}, { kind: 'note', id: firm.practice }],
    // It is given the subject alone, and nothing else that it may ask for.
    [{ input: z.strictObject({ practice_id: z.uuid() }) }, undefined],
  ] as const) {
    const of = leased(server, name, firm, subject && { subject });
    const runs = sample(never, change);
    assert.deepEqual(await runs.run(of), { outcome: 'failed', because: 'bad_input' });
    assert.deepEqual(eventsOf(of), [{ outcome: 'failed', practice: null }]);
    assert.deepEqual([runs.ran(), runs.calls, stands(of)], [0, ['actStep'], hasFailed]);
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'warn', code: 'operation.refused', op: 'sample.note_run', job: of.job },
        answer: 'invalid_input',
      },
    ]);
  }
});

test('dispatchStep: a refusal of the handler undoes what it wrote, and is recorded with the end [FR-P3-040, ADR-014, LD-201]', async () => {
  const firm = newFirm(server, name);
  /** The database refuses a second note of the same words, and the handler says so in its way. */
  const twice = async (input: StepInput, context: HandlerContext): Promise<unknown> => {
    await runNote(input, context);
    return runNote(input, context).catch(throwing(new RefusedWith('conflict')));
  };
  for (const [handler, answer] of [
    [afterwards(throwing(new RefusedWith('not_found'))), 'not_found'],
    [afterwards(throwing(new Refused('no'))), 'refused'],
    // An event of the work is one of something done, which this was not.
    [
      afterwards(async ({ audit }) => {
        await audit();
        throw new RefusedWith('refused');
      }),
      'refused',
    ],
    [twice, 'conflict'],
  ] as const) {
    const of = leased(server, name, firm);
    const runs = sample(handler);
    assert.deepEqual(await runs.run(of), { outcome: 'failed', because: 'refused' }, answer);
    assert.deepEqual(eventsOf(of), [{ outcome: 'refused', practice: firm.practice }]);
    assert.deepEqual([runs.ran(), runs.calls, stands(of)], [1, ['actStep'], hasFailed]);
    assert.equal(notesOf(firm.practice), 0);
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'warn', code: 'operation.refused', op: 'sample.note_run', job: of.job },
        answer,
      },
    ]);
  }
});

test('dispatchStep: an error of the handler is recorded, counted, and tried again later [FR-P3-040, SR-P2-050, ADR-014, LD-201]', async () => {
  const firm = newFirm(server, name);
  const failed = { outcome: 'failed', practice: firm.practice };
  /** By hand: 60 seconds, and up to 30 more. */
  for (const [random, seconds] of [
    [0, 60],
    [0.5, 75],
    [0.999_999, 90],
  ] as const) {
    const of = leased(server, name, firm);
    const since = now();
    const error = new Error('of the handler');
    const runs = sample(afterwards(throwing(error)), {}, { random: () => random });
    assert.deepEqual(await runs.run(of), failedOnce);
    assert.deepEqual([runs.ran(), runs.calls], [1, ['actStep', 'actStep']]);
    assert.deepEqual([eventsOf(of), stands(of)], [[failed], waitsCounted]);
    assert.ok(waitsFor(of, seconds, since), String(seconds));
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'error', code: 'operation.failed', op: 'sample.note_run', job: of.job },
        ...{ answer: 'failed', error: 'Error' },
      },
    ]);
  }

  // The last failure that is allowed: that it failed, and that it failed for good.
  const last = leased(server, name, firm, { failures: 2 });
  const runs = sample(afterwards(throwing(new Error('of the handler'))));
  assert.deepEqual(await runs.run(last), { outcome: 'failed', because: 'used_up' });
  assert.deepEqual([eventsOf(last), stands(last)], [[failed, failed], hasFailed]);

  // What the handler returned, or left out, is as wrong as an error.
  for (const [what, handler] of [
    ['a wrong output', afterwards(({ audit }) => audit().then(() => ({ id: 'no uuid' })))],
    ['no event', afterwards(() => ({ id: firm.practice }))],
    // The commit is refused, and not lost: that it was not kept is known.
    [
      'a commit that is refused',
      async (input: StepInput, { audit, principal, query }: HandlerContext) => {
        await query(
          `INSERT INTO sample.note (id, firm_id, practice_id, body, after_id)
           VALUES (pg_catalog.uuidv7(), $1, $2, 'spoils the commit', $3)`,
          [principal.firmId, input.subject.id, noNote],
        );
        return { id: await audit() };
      },
    ],
    ['a promise that fails later', () => Promise.reject(new Error('later'))],
    [
      'a call that it left running',
      afterwards(({ query }) => (void query('SELECT 1').catch(() => null), {})),
    ],
    // A failure that was kept from the dispatcher is one all the same.
    [
      'a statement that failed',
      afterwards(async ({ audit, query }) => {
        await query('SELECT 1 / 0').catch(() => undefined);
        return { id: await audit().catch(() => firm.practice) };
      }),
    ],
  ] as const) {
    const of = leased(server, name, firm);
    const wrong = sample(handler);
    assert.deepEqual(await wrong.run(of), failedOnce, what);
    assert.deepEqual([eventsOf(of), stands(of)], [[failed], waitsCounted], what);
  }
  assert.equal(notesOf(firm.practice), 0);

  // More than one event is what the handler says of its work.
  const of = leased(server, name, firm);
  const both = sample(async (input, context) => {
    await context.audit();
    return noteRun.handler(input, context);
  });
  assert.deepEqual(await both.run(of), { outcome: 'job_done' });
  assert.deepEqual(outcomesOf(of), ['done', 'done']);
});

/** Another transaction that holds a note until it is told what to do: ask for one more, or end. */
async function rival(
  first: string,
): Promise<{ goOn: (second: string | null) => void; over: Promise<unknown> }> {
  const held = Promise.withResolvers<undefined>();
  const next = Promise.withResolvers<string | null>();
  const lock = 'SELECT sample.lock_for_ever($1)';
  const over = ofStaff().inScope(tokenOf('manager'), async ({ query }) => {
    await query(lock, [first]);
    held.resolve(undefined);
    const second = await next.promise;
    if (second !== null) await query(lock, [second]);
  });
  await Promise.race([held.promise, over]);
  return { goOn: next.resolve, over };
}
const busy = { outcome: 'waits', because: 'busy' };

test(
  'dispatchStep: a lock that came too late and a deadlock are not counted [ADR-055, LD-201]',
  { timeout: 60_000 },
  async () => {
    const firm = newFirm(server, name);
    const [one, two] = [randomUUID(), randomUUID()];
    sql(`INSERT INTO sample.note (id, firm_id, practice_id, body)
       VALUES ('${one}', '${firm.firm}', '${firm.practice}', 'one'), ('${two}', '${firm.firm}', '${firm.practice}', 'two')`);
    const loose = database({ checkLockOrder: false });

    const late = leased(server, name, firm, { failures: 2 });
    const holder = await rival(two);
    const waits = sample(afterwards(({ query }) => query('SELECT sample.lock_soon($1)', [two])));
    const since = now();
    assert.deepEqual(await waits.run(late), busy);
    holder.goOn(null);
    await holder.over;
    assert.deepEqual(
      [waits.calls, waits.said()[0]?.code],
      [['actStep', 'actStep'], 'operation.failed'],
    );
    assert.deepEqual([eventsOf(late), stands(late)], [[], 'ready 2 free of running']);
    assert.ok(waitsFor(late, 75, since));

    // The ring is closed by the step, and the rival never looks for one: the step is ended.
    const ringed = leased(server, name, firm, { failures: 2 });
    const other = await rival(two);
    const meets = sample(
      afterwards(async ({ takeLocks }) => {
        await takeLocks([{ table: 'sample.note', ids: [one] }]);
        other.goOn(one);
        while (sql('SELECT count(*) FROM pg_catalog.pg_locks WHERE NOT granted') === '0') {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await takeLocks([{ table: 'sample.note', ids: [two] }]);
      }),
      {},
      { on: loose },
    );
    assert.deepEqual(await meets.run(ringed), busy);
    await other.over;
    assert.equal(meets.said()[0]?.code, 'operation.deadlock');
    assert.deepEqual([eventsOf(ringed), stands(ringed)], [[], 'ready 2 free of running']);
    assert.equal(notesOf(firm.practice), 2);
  },
);

test('dispatchStep: a conflict, a work that took too long and a lost connection are counted [ADR-055, NFR-RES-06, LD-201]', async () => {
  const firm = newFirm(server, name);
  const short = database({ workLimit: 100 });
  /** Never ends by itself. */
  const slow = (): Promise<never> => new Promise(() => undefined);
  const cutOff = afterwards(async ({ query }) => {
    const [row] = await query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    assert.equal(sql(`SELECT pg_terminate_backend(${String(row?.pid)}, 10000)`), 't');
    await query('SELECT 1');
  });
  const conflict = afterwards(({ query }) => query('SELECT sample.conflict()'));
  for (const [what, handler, instead] of [
    ['a conflict', conflict, {}],
    ['the limit of the work', slow, { actStep: [short.actStep] }],
    ['a lost connection', cutOff, {}],
  ] as const) {
    const of = leased(server, name, firm);
    const since = now();
    const runs = sample(handler, {}, { instead });
    assert.deepEqual(await runs.run(of), busy, what);
    assert.deepEqual(runs.calls, ['actStep', 'actStep'], what);
    assert.deepEqual([eventsOf(of), stands(of)], [[], waitsCounted], what);
    assert.ok(waitsFor(of, 75, since), what);
  }
  assert.equal(notesOf(firm.practice), 0);

  // Nobody would else know why a job failed that no try mended.
  const last = leased(server, name, firm, { failures: 2 });
  assert.deepEqual(await sample(conflict).run(last), { outcome: 'failed', because: 'used_up' });
  assert.deepEqual(eventsOf(last), [{ outcome: 'failed', practice: firm.practice }]);
  assert.equal(stands(last), hasFailed);
});

test('dispatchStep: the last failure is recorded without what is outside the scope, and a wrong target is told [FR-P3-040, ADR-014, LD-201, LD-220]', async () => {
  const firm = newFirm(server, name);
  const conflict = ({ query }: HandlerContext) => query('SELECT sample.conflict()');
  const handler = (_: StepInput, context: HandlerContext): unknown => conflict(context);
  sql(`UPDATE identity.role_permission SET scope_mark = 'firm'`);
  try {
    // A practice that the job does not hold cannot be named, and that is no reason to say nothing.
    const outside = leased(server, name, firm, { failures: 2 });
    const elsewhere = sample(handler, { target: () => ({ practices: [firm.other] }) });
    assert.deepEqual(await elsewhere.run(outside), { outcome: 'failed', because: 'used_up' });
    assert.deepEqual(eventsOf(outside), [{ outcome: 'failed', practice: null }]);
    assert.deepEqual([elsewhere.ran(), stands(outside)], [1, hasFailed]);

    // Only for that reason: a record that is wrong in another way is a mistake of ours, which no
    // event without it hides.
    for (const type of ['part', 'upload', 'not_a_type']) {
      const of = leased(server, name, firm, { failures: 2 });
      const target = () => ({ firm: true, records: [{ type, id: firm.person }] });
      const wrong = sample(handler, { target });
      assert.deepEqual(await wrong.run(of), { outcome: 'unknown' }, type);
      assert.deepEqual([wrong.ran(), eventsOf(of)], [1, []], type);
      assert.equal(stands(of), 'ready 2 leased of queued', type);
      assert.deepEqual(
        wrong.said().map(({ level, code }) => [level, code]),
        [
          // What the handler came to, and then the event that the trail refused.
          ['error', 'operation.failed'],
          ['error', 'operation.failed'],
        ],
        type,
      );
    }
  } finally {
    sql(`UPDATE identity.role_permission SET scope_mark = 'assigned'`);
  }
});

test('dispatchStep: a failure before the step was opened is not counted, and leaves no event [ADR-014, NFR-RES-06, LD-201]', async () => {
  const firm = newFirm(server, name);
  for (const [error, because, answer] of [
    [new DatabaseError('busy'), 'busy', 'busy'],
    [new DatabaseError('gone'), 'busy', 'failed'],
    // Whatever it was: nothing of the step has run.
    [new DatabaseError('defect'), 'failed', 'failed'],
  ] as const) {
    for (const base of [noteRun, noteCount]) {
      const of = leased(server, name, firm, { failures: 2 });
      const since = now();
      const closed: StepDatabase['actStep'] = () => Promise.reject(error);
      const runs = sample(never, {}, { base, instead: { actStep: [closed] } });
      assert.deepEqual(await runs.run(of), { outcome: 'waits', because }, error.kind);
      assert.deepEqual([runs.ran(), runs.calls], [0, ['actStep', 'actStep']]);
      assert.deepEqual([eventsOf(of), stands(of)], [[], 'ready 2 free of running']);
      assert.ok(waitsFor(of, 75, since));
      // The second transaction tells what the first could not.
      assert.deepEqual(runs.said(), [
        {
          ...{ level: 'error', code: 'operation.failed', op: 'sample.note_run', job: of.job },
          ...{ answer, error: 'DatabaseError' },
        },
      ]);
    }
  }

  // One that was opened is counted, and recorded by an action that is asked for again.
  const of = leased(server, name, firm, { failures: 2 });
  tokens.push(of.token);
  const registry = registryWith([ran], noteRun);
  let asked = 0;
  const find: typeof registry.find = (purpose) => {
    asked += 1;
    if (asked === 1) throw new Error('this cannot be read');
    return registry.find(purpose);
  };
  const { dispatchStep } = dispatcher({ registry: { ...registry, find }, database: db, logger });
  assert.deepEqual(await dispatchStep(of), { outcome: 'failed', because: 'used_up' });
  assert.deepEqual([outcomesOf(of), stands(of)], [['failed', 'failed'], hasFailed]);
});

test('dispatchStep: why a notice was refused by the database is told to the log by its name [FR-P5-005, NFR-SEC-09, LD-224]', async () => {
  const of = leased(server, name, newFirm(server, name));
  const error = new DatabaseError('defect', '55000', 'notice_not_ready');
  const runs = sample(() => Promise.reject(error));
  assert.deepEqual(await runs.run(of), { outcome: 'waits', because: 'failed' });
  assert.deepEqual(runs.said(), [
    {
      ...{ level: 'error', code: 'operation.failed', op: 'sample.note_run', job: of.job },
      ...{ answer: 'failed', reason: 'notice_not_ready', error: 'DatabaseError' },
    },
  ]);
});

test('dispatchStep: a refusal that comes after the limit of the work is not told [NFR-RES-06, LD-201]', async () => {
  const of = leased(server, name, newFirm(server, name));
  const limit = Promise.withResolvers<never>();
  const release = Promise.withResolvers<undefined>();
  /** The limit of the package, which comes when the handler has begun, and not by a clock. */
  const limited: StepDatabase['actStep'] = (step, token, act, work) =>
    db.actStep(step, token, act, (tx) => Promise.race([work(tx), limit.promise]));
  const runs = sample(
    async () => {
      limit.reject(new DatabaseError('timeout'));
      await release.promise;
      throw new RefusedWith('refused');
    },
    {},
    { instead: { actStep: [limited] } },
  );
  assert.deepEqual(await runs.run(of), busy);
  const [line, ...more] = runs.said();
  assert.deepEqual([line?.code, line?.job, more], ['operation.failed', of.job, []]);
  release.resolve(undefined);
  // Nothing more is sent for it, so all that follows is over within a turn.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.said().length, 1);
  assert.deepEqual([runs.ran(), eventsOf(of), stands(of)], [1, [], waitsCounted]);
});

test('dispatchStep: after a commit that was not answered nothing more is sent [ADR-014, NFR-RES-06, LD-201]', async () => {
  const firm = newFirm(server, name);
  const between = await lossy(pooler.url(name, jobLogin));
  const on = database({ connections: 1, connectionString: between.url });
  const losing = (how: () => void) => async (input: StepInput, context: HandlerContext) => {
    const row = await noteRun.handler(input, context);
    how();
    return row;
  };
  // Of the two the caller cannot know which it was. The next take, or its absence, tells.
  for (const [how, events, stood, notes] of [
    [between.cut, [], 'ready 0 leased of queued', 0],
    [between.lose, ['done'], 'of done', 1],
  ] as const) {
    const of = leased(server, name, firm);
    const runs = sample(losing(how), {}, { on });
    assert.deepEqual(await runs.run(of), { outcome: 'unknown' });
    assert.deepEqual([runs.ran(), runs.calls], [1, ['actStep']]);
    // The server can still be at it when the connection is gone.
    while (
      sql(
        `SELECT count(*) FROM pg_stat_activity WHERE datname = '${name}' AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`,
      ) !== '0'
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual([outcomesOf(of), stands(of), notesOf(firm.practice)], [events, stood, notes]);
    assert.deepEqual(runs.said(), [
      {
        ...{ level: 'error', code: 'operation.unrecorded', op: 'sample.note_run', job: of.job },
        ...{ answer: 'failed', error: 'DatabaseError' },
      },
    ]);
  }
});

test('dispatchStep: a step that may not open any more has its job stopped, once [FR-P2-069, ADR-014, LD-201]', async () => {
  for (const [change, outcome, state] of [
    [
      `UPDATE identity.account SET state = 'suspended' WHERE id = '$person'`,
      'stopped',
      'of stopped',
    ],
    [
      `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now() WHERE account_id = '$person'`,
      'stopped',
      'of stopped',
    ],
    [
      `UPDATE identity.firm SET state = 'closed', restricted_administration = NULL WHERE id = '$firm'`,
      'stopped',
      'of stopped',
    ],
    [
      `UPDATE identity.job SET state = 'done', finished_at = now() WHERE firm_id = '$firm'`,
      'removed',
      'of done',
    ],
  ] as const) {
    const firm = newFirm(server, name);
    const of = leased(server, name, firm);
    sql(change.replace('$person', firm.person).replace('$firm', firm.firm));
    const runs = sample(never);
    assert.deepEqual(await runs.run(of), { outcome }, change);
    assert.deepEqual([runs.ran(), runs.calls], [0, ['actStep', 'stopJob']]);
    assert.deepEqual([eventsOf(of), stands(of)], [[], state]);
  }

  // It would open now, or somebody else has it by now, or the stop does not come to pass.
  const firm = newFirm(server, name);
  const refused: StepDatabase['actStep'] = () => Promise.resolve({ answer: 'rights_gone' });
  const gone: StepDatabase['stopJob'] = () => Promise.resolve('gone');
  const broken: StepDatabase['stopJob'] = () => Promise.reject(new DatabaseError('gone'));
  for (const [stops, outcome] of [
    [[], 'not_stopped'],
    [[gone], 'gone'],
    [[broken], 'unknown'],
  ] as const) {
    const of = leased(server, name, firm);
    const runs = sample(never, {}, { instead: { actStep: [refused], stopJob: [...stops] } });
    assert.deepEqual(await runs.run(of), { outcome });
    assert.deepEqual(
      [runs.calls, stands(of)],
      [['actStep', 'stopJob'], 'ready 0 leased of queued'],
    );
  }
});

test('dispatchStep: a lease that is not ours is dropped, and a change while opening is tried once more [ADR-014, NFR-RES-06, LD-201]', async () => {
  const firm = newFirm(server, name);
  // The worker was late and the step was taken again.
  const late = leased(server, name, firm);
  sql(`UPDATE queue.step SET lease_until = now() - interval '1 second' WHERE id = '${late.step}'`);
  const next = taken(server, name, late.job);
  const runs = sample();
  assert.deepEqual(await runs.run(late), { outcome: 'gone' });
  assert.deepEqual(
    [runs.ran(), runs.calls, stands(late)],
    [0, ['actStep'], 'ready 0 leased of queued'],
  );
  assert.deepEqual(await runs.run(next), { outcome: 'job_done' });

  const changed: StepDatabase['actStep'] = () => Promise.resolve({ answer: 'changed' });
  const of = leased(server, name, firm);
  sql(`UPDATE sample.note SET body = 'an earlier one' WHERE practice_id = '${firm.practice}'`);
  const twice = sample(undefined, {}, { instead: { actStep: [changed, changed] } });
  assert.deepEqual(await twice.run(of), { outcome: 'again' });
  assert.deepEqual([twice.ran(), twice.calls], [0, ['actStep', 'actStep']]);
  const once = sample(undefined, {}, { instead: { actStep: [changed] } });
  assert.deepEqual(await once.run(of), { outcome: 'job_done' });
  assert.deepEqual([once.ran(), once.calls, outcomesOf(of)], [1, ['actStep', 'actStep'], ['done']]);
});

test('dispatchStep: a failure is not recorded of a step that may not open any more [FR-P2-069, ADR-014, LD-201]', async () => {
  const firm = newFirm(server, name);
  const of = leased(server, name, firm);
  const runs = sample(
    afterwards(() => {
      sql(`UPDATE identity.account SET state = 'suspended' WHERE id = '${firm.person}'`);
      throw new Error('of the handler');
    }),
  );
  assert.deepEqual(await runs.run(of), { outcome: 'stopped' });
  assert.deepEqual([runs.ran(), runs.calls], [1, ['actStep', 'actStep', 'stopJob']]);
  assert.deepEqual([eventsOf(of), stands(of)], [[], 'of stopped']);

  // The other answers of the opener are taken here as at first.
  const again = newFirm(server, name);
  const { actStep } = db;
  const changed: StepDatabase['actStep'] = () => Promise.resolve({ answer: 'changed' });
  const gone: StepDatabase['actStep'] = () => Promise.resolve({ answer: 'gone' });
  const broken: StepDatabase['actStep'] = () => Promise.reject(new DatabaseError('busy'));
  for (const [second, outcome, calls] of [
    [[changed], failedOnce, 3],
    [[changed, changed], { outcome: 'again' }, 3],
    [[gone], { outcome: 'gone' }, 2],
    // There is no third.
    [[broken], { outcome: 'unknown' }, 2],
  ] as const) {
    const step = leased(server, name, again);
    const fails = sample(
      throwing(new Error('of the handler')),
      {},
      { instead: { actStep: [actStep, ...second] } },
    );
    assert.deepEqual(await fails.run(step), outcome);
    assert.deepEqual(fails.calls, Array(calls).fill('actStep'));
    // Of two errors both are told, the first of them first.
    assert.deepEqual(
      fails.said().map(({ error }) => error),
      outcome.outcome === 'unknown' ? ['Error', 'DatabaseError'] : ['Error'],
    );
    assert.equal(fails.ran(), 1);
  }
});

test('dispatchStep: whatever is thrown on the way becomes an outcome [SR-P2-050, ADR-006, LD-201]', async () => {
  const firm = newFirm(server, name);
  const trap = throwing(new Error('this cannot be read'));
  const unreadable: unknown = new Proxy({}, { get: trap, getPrototypeOf: trap });
  for (const [what, handler, change] of [
    ['nothing', throwing(undefined), {}],
    ['a text', throwing('a text'), {}],
    ['what cannot be read', throwing(unreadable), {}],
    ['a frozen error', throwing(Object.freeze(new Error('frozen'))), {}],
    // It ran before any commit, whatever its error says of itself.
    ['what calls itself unknown', throwing(Object.assign(new Error(), { outcome: 'unknown' })), {}],
    [
      'a promise of its own',
      () => ({
        then: (_: unknown, no: (error: unknown) => void) => {
          no(7);
        },
      }),
      {},
    ],
    ['the parser', never, { input: stepInput().refine(trap) }],
    ['the target', never, { target: trap }],
    ['a target that refuses', never, { target: throwing(new RefusedWith('not_found')) }],
    ['a target that is promised', never, { target: () => Promise.reject(new Error('late')) }],
  ] as const) {
    const of = leased(server, name, firm);
    const runs = sample(handler, change);
    assert.deepEqual(await runs.run(of), failedOnce, what);
    assert.deepEqual([outcomesOf(of), stands(of)], [['failed'], waitsCounted], what);
  }

  const registry = registryWith([ran], noteRun);
  const of = leased(server, name, firm);
  tokens.push(of.token);
  // While the registry fails no action is known, and a failure is not counted without its event.
  const lost = dispatcher({
    registry: { ...registry, find: trap },
    database: db,
    logger,
  });
  assert.deepEqual(await lost.dispatchStep(of), { outcome: 'unknown' });
  assert.deepEqual([eventsOf(of), stands(of)], [[], 'ready 0 leased of queued']);

  // A log that fails loses its line and no step.
  const [step, other] = [leased(server, name, firm), leased(server, name, firm)];
  tokens.push(step.token, other.token);
  const silent = { info: trap, warn: trap, error: trap };
  const mute = dispatcher({
    registry: registryWith([ran], { ...noteRun, handler: trap }),
    database: db,
    logger: silent,
  });
  assert.deepEqual(await mute.dispatchStep(step), failedOnce);
  // A wait that nobody can say is none.
  const lame = dispatcher({
    registry: registryWith([ran], { ...noteRun, handler: trap }),
    database: db,
    logger,
    random: trap,
  });
  assert.deepEqual(await lame.dispatchStep(other), { outcome: 'unknown' });
  assert.equal(stands(other), 'ready 0 leased of queued');

  // A call that is none, a step that no database wrote, and a database that is not there.
  const all = dispatcher({ registry, database: db, logger });
  for (const call of [
    null,
    undefined,
    7,
    {},
    unreadable,
    { step: 'x', token: of.token },
    { step: of.step },
  ]) {
    assert.deepEqual(await all.dispatchStep(call as StepCall), { outcome: 'unknown' });
  }
  const closed = database();
  await closed.end();
  assert.deepEqual(await sample(never, {}, { on: closed }).run(of), { outcome: 'unknown' });
});

test('dispatchStep: a step works under the scope of its own firm alone [FR-P2-001, SR-P2-006, LD-201]', async () => {
  const firms = [newFirm(server, name), newFirm(server, name)];
  const visible: unknown[] = [];
  const reading = async (input: StepInput, context: HandlerContext): Promise<unknown> => {
    const row = await runNote(input, context);
    const rowsSeen = await context.query('SELECT DISTINCT firm_id FROM sample.note');
    const events = await context
      .attempt(({ query }) => query('SELECT id FROM audit.event'))
      .catch((error: unknown) => (error as DatabaseError).kind);
    visible.push([rowsSeen, events]);
    await context.audit();
    return row;
  };
  const steps = firms.map((firm) => leased(server, name, firm));
  for (const step of steps) {
    assert.deepEqual(await sample(reading).run(step), { outcome: 'job_done' });
  }
  assert.deepEqual(
    visible,
    firms.map(({ firm }) => [[{ firm_id: firm }], 'denied']),
  );
  assert.deepEqual(
    steps.map(({ job }) => sql(`SELECT firm_id FROM audit.event WHERE job_id = '${job}'`)),
    firms.map(({ firm }) => firm),
  );

  // Not by naming the other either.
  const [one, two] = firms;
  assert.ok(one && two);
  const of = leased(server, name, one);
  const before = notesOf(two.practice);
  const across = sample((_, context) =>
    runNote({ subject: { kind: 'practice', id: two.practice } }, context, 'of the neighbour'),
  );
  assert.deepEqual(await across.run(of), failedOnce);
  assert.equal(notesOf(two.practice), before);
});

test('dispatchStep: the token of a lease is in no line and in no event [NFR-SEC-09, LD-201]', () => {
  assert.ok(lines.length > 40 && tokens.length > 40);
  const known = [
    'time',
    'level',
    'service',
    'build',
    'code',
    'op',
    'job',
    'answer',
    'reason',
    'error',
  ];
  for (const line of lines) {
    const whole = JSON.parse(line) as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(whole).filter((key) => !known.includes(key)),
      [],
      line,
    );
  }
  const written = [
    lines.join(''),
    JSON.stringify(lines),
    sql(`SELECT string_agg(to_jsonb(e)::text, ' ') FROM audit.event AS e WHERE job_id IS NOT NULL`),
  ].join(' ');
  for (const token of tokens) {
    for (const form of formsOf(token)) assert.equal(written.includes(form), false);
  }
  for (const message of ['of the handler', 'this cannot be read', 'a note of a step']) {
    assert.equal(written.includes(message), false, message);
  }
});
