import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { Client } from 'pg';
import { DatabaseError } from './errors.ts';
import {
  openDatabase,
  type Act,
  type ActStepTransaction,
  type StepDatabase,
  type StepEnd,
  type StepPrincipal,
  type StepRecord,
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
  leased,
  note1,
  queued,
  role,
  rowsOf,
  subject,
  taken,
  uuid,
  type Step,
} from './test-support/steps.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
let db: StepDatabase;
before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  // A long wait, so that no test depends on how fast a busy machine comes to its end.
  server.sql(name, `ALTER ROLE ${role} IN DATABASE ${name} SET lock_timeout = '10s'`);
  pooler = await productPooler(server, (login) =>
    login.name === role ? { ...login, connections: 2 } : login,
  );
  db = openDatabase({
    connectionString: pooler.url(name, role),
    tables: [
      ...tables,
      { name: 'sample.note', lockPlace: { place: 3, within: 0 } },
      { name: 'sample.item', lockPlace: { place: 5, within: 0 } },
    ],
    connections: 2,
  });
});

/** A test that hangs is ended by its own time-out, which does not keep the process alive. */
const awake = setInterval(() => undefined, 1000);
after(async () => {
  clearInterval(awake);
  await db.end();
  server.stop();
});

const sql = (text: string): string => server.sql(name, text);
const notes = (body: string): number =>
  Number(sql(`SELECT count(*) FROM sample.note WHERE body = '${body}'`));
const add = (tx: Pick<ActStepTransaction, 'query' | 'principal'>, body: string): Promise<unknown> =>
  tx.query('INSERT INTO sample.note (id, firm_id, body) VALUES (pg_catalog.uuidv7(), $1, $2)', [
    tx.principal.firmId,
    body,
  ]);
const states = ({ id, job }: Step): string =>
  sql(`SELECT concat_ws(' ', (SELECT state || ' ' || failures FROM queue.step WHERE id = '${id}'), 'of', state)
         FROM identity.job WHERE id = '${job}'`);

interface Seen {
  action: string;
  outcome: string;
  session: string | null;
  practice: string | null;
  person: string;
  record: string | null;
  waits: boolean;
}
/** The events that name the job, oldest first, with what their identifiers stand for. */
const eventsOf = ({ job }: Step): Seen[] =>
  JSON.parse(
    sql(
      `SELECT coalesce(json_agg(json_build_object(
                'action', e.action, 'outcome', e.outcome, 'session', e.session_id,
                'practice', e.practice_id,
                'person', (SELECT subject_id FROM audit.identity_record r
                            WHERE r.firm_id = e.firm_id AND r.internal_identifier = e.actor_identifier),
                'record', (SELECT subject_id FROM audit.identity_record r
                            WHERE r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier),
                'waits', EXISTS (SELECT FROM audit.event_unsealed u
                                  WHERE u.event_id = e.id AND u.firm_id = e.firm_id))
              ORDER BY e.id), '[]')
         FROM audit.event e WHERE e.job_id = '${job}'`,
    ),
  ) as Seen[];
const outcomesOf = (step: Step): string[] => eventsOf(step).map(({ outcome }) => outcome);
const allEvents = (): string => sql('SELECT count(*) FROM audit.event');

const act: Act = { action: 'note.add' };
const seen: Seen = {
  action: 'note.add',
  outcome: 'done',
  session: null,
  practice: null,
  person: billerA,
  record: null,
  waits: true,
};
const waits = { end: 'retry', waitSeconds: 0, counted: true } as const;

/** Work that ends as it is told, after so many events. */
const only =
  (told: StepEnd & { recorded?: StepRecord }, events = 0) =>
  async (tx: ActStepTransaction) => {
    for (let count = 0; count < events; count += 1) await tx.audit();
    return { value: null, ...told };
  };

async function refused(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('it was not refused');
}
const kindOf = (error: unknown): string =>
  error instanceof DatabaseError ? error.kind : `not of the database: ${String(error)}`;

test('actStep: an effect, its event and the end of the step are kept together, and the event names the job [FR-P3-004, FR-P3-044, FR-P3-163, ADR-014, LD-200]', async () => {
  const of = leased(server, name);
  let principal: StepPrincipal | undefined;
  const answer = await db.actStep(
    of.id,
    of.token,
    { action: 'note.add', origin: { country: 'US' } },
    async (tx) => {
      ({ principal } = tx);
      await add(tx, 'of a step with an event');
      const id = await tx.audit({
        practice: a1,
        record: { type: 'note', id: note1 },
        detail: { count: 1 },
      });
      assert.match(id, /^[0-9a-f-]{36}$/);
      await tx.attempt((inner) => inner.audit());
      assert.equal(allEvents(), '0', 'nothing is seen outside before the end');
      return { value: 'kept', end: 'finish' };
    },
  );
  assert.deepEqual(answer, { answer: 'job_done', value: 'kept' });
  assert.equal(notes('of a step with an event'), 1);
  assert.deepEqual(eventsOf(of), [{ ...seen, practice: a1, record: note1 }, seen]);
  assert.equal(
    sql(
      `SELECT DISTINCT concat_ws(' ', firm_id, on_behalf, country) FROM audit.event WHERE job_id = '${of.job}'`,
    ),
    `${firmA} none US`,
  );

  // Nothing of the lease is in it, in any form, and beside the event is what the work said.
  const rows = sql(
    `SELECT string_agg(to_jsonb(e)::text, ' ') FROM audit.event e WHERE job_id = '${of.job}'`,
  );
  for (const form of [...formsOf(of.token), of.id, subject]) assert.ok(!rows.includes(form));
  assert.equal(
    sql(`SELECT string_agg(detail::text, ' ') FROM audit.event WHERE job_id = '${of.job}'`),
    '{"count": 1}',
  );
  assert.equal(principal?.jobId, of.job);
});

test('actStep: a step that wrote no event is undone, and keeps its lease [FR-P3-001, ADR-014, LD-200]', async () => {
  const of = leased(server, name, { failures: 2 });
  const stands = rowsOf(server, name, of);
  const before = allEvents();
  for (const [end, recorded] of [
    [{ end: 'finish' }, undefined],
    [{ end: 'finish' }, 'done'],
    [waits, undefined],
    [waits, 'done'],
  ] as const) {
    const error = await refused(
      db.actStep(of.id, of.token, act, async (tx) => {
        await add(tx, 'without an event');
        // One that was undone with its attempt is none.
        await refused(
          tx.attempt(async (inner) => {
            await inner.audit();
            throw new Error('the attempt fails');
          }),
        );
        return { value: null, ...end, ...(recorded && { recorded }) };
      }),
    );
    assert.equal(kindOf(error), 'defect');
    assert.equal(rowsOf(server, name, of), stands);
  }
  assert.deepEqual([notes('without an event'), allEvents()], [0, before]);
  assert.equal(
    (await db.actStep(of.id, of.token, act, only({ end: 'finish' }, 1))).answer,
    'job_done',
  );
  assert.deepEqual(eventsOf(of), [seen]);
});

test('actStep: a refusal or a failure is recorded in the transaction that ends the step [FR-P3-040, ADR-014, LD-200]', async () => {
  const about: Act = {
    action: 'note.add',
    subject: { practice: a1, record: { type: 'note', id: note1 } },
  };
  for (const recorded of ['refused', 'failed'] as const) {
    const of = leased(server, name);
    let transaction = '';
    const answer = await db.actStep(of.id, of.token, about, async (tx) => {
      const [row] = await tx.query<{ id: string }>('SELECT pg_current_xact_id()::xid::text AS id');
      transaction = row?.id ?? '';
      return { value: 7, end: 'fail', recorded };
    });
    assert.deepEqual(answer, { answer: 'failed', value: 7 });
    assert.deepEqual(eventsOf(of), [{ ...seen, outcome: recorded, practice: a1, record: note1 }]);
    assert.equal(states(of), 'failed 3 of failed');
    // The step and its job were ended by the transaction of the work.
    assert.equal(
      sql(`SELECT string_agg(DISTINCT xmin::text, ' ') FROM (
             SELECT xmin FROM queue.step WHERE id = '${of.id}'
             UNION ALL SELECT xmin FROM identity.job WHERE id = '${of.job}') AS written`),
      transaction,
    );
  }
  // And the event with them: when the end does not come to pass there is none.
  const lost = leased(server, name, { failures: 2 });
  assert.deepEqual(
    await db.actStep(
      lost.id,
      lost.token,
      about,
      only({ ...waits, recorded: 'failed' }),
      async (tx) => {
        await tx.query('SELECT sample.take_away($1)', [lost.id]);
      },
    ),
    { answer: 'gone' },
  );
  assert.deepEqual(eventsOf(lost), []);
  // A failure that is tried again later.
  const later = leased(server, name);
  assert.equal(
    (await db.actStep(later.id, later.token, about, only({ ...waits, recorded: 'failed' }))).answer,
    'waits',
  );
  assert.deepEqual([outcomesOf(later), states(later)], [['failed'], 'ready 1 of running']);

  // What it was about is outside the scope, which may be why: it is recorded without it.
  const outside = leased(server, name);
  await db.actStep(
    outside.id,
    outside.token,
    { action: 'note.add', subject: { practice: a2, record: { type: 'note', id: uuid('19') } } },
    only({ end: 'fail', recorded: 'refused' }),
  );
  assert.deepEqual(eventsOf(outside), [{ ...seen, outcome: 'refused' }]);
  assert.equal(
    sql(
      `SELECT count(*) FROM audit.identity_record WHERE subject_id IN ('${a2}', '${uuid('19')}')`,
    ),
    '0',
  );
  // Only for that reason: a subject that is wrong otherwise is told, and nothing is kept.
  const mistaken = leased(server, name);
  const stands = rowsOf(server, name, mistaken);
  assert.equal(
    kindOf(
      await refused(
        db.actStep(
          mistaken.id,
          mistaken.token,
          { action: 'note.add', subject: { record: { type: 'not_a_type', id: note1 } } },
          only({ end: 'fail', recorded: 'refused' }),
        ),
      ),
    ),
    'reference',
  );
  assert.equal(rowsOf(server, name, mistaken), stands);
  assert.deepEqual(eventsOf(mistaken), []);
});

test('actStep: what is recorded and how the step ends have to agree [ADR-014, LD-200]', async () => {
  const ends = { finish: { end: 'finish' }, retry: waits, fail: { end: 'fail' } } as const;
  // By hand: what an end answers with an outcome, and how many events the work has written.
  const table: [StepRecord | undefined, keyof typeof ends, number, string][] = [
    [undefined, 'finish', 1, 'job_done'],
    [undefined, 'retry', 1, 'waits'],
    [undefined, 'fail', 1, 'defect'],
    ['done', 'finish', 1, 'job_done'],
    ['done', 'retry', 1, 'waits'],
    ['done', 'fail', 1, 'defect'],
    ['refused', 'finish', 0, 'defect'],
    ['refused', 'retry', 0, 'defect'],
    ['refused', 'fail', 0, 'failed'],
    ['failed', 'finish', 0, 'defect'],
    ['failed', 'retry', 0, 'waits'],
    ['failed', 'fail', 0, 'failed'],
    ['nothing', 'finish', 0, 'job_done'],
    ['nothing', 'retry', 0, 'waits'],
    ['nothing', 'fail', 0, 'failed'],
    // An event of the work says "done", which is none of these.
    ['refused', 'fail', 1, 'defect'],
    ['failed', 'fail', 1, 'defect'],
    ['failed', 'retry', 1, 'defect'],
    ['nothing', 'finish', 1, 'defect'],
    ['nothing', 'retry', 1, 'defect'],
    ['nothing', 'fail', 1, 'defect'],
  ];
  const outcomes: string[][] = [];
  for (const [recorded, end, events, expected] of table) {
    const said = `${String(recorded)} ${end} ${String(events)}`;
    const of = leased(server, name);
    const stands = rowsOf(server, name, of);
    const told = { ...ends[end], ...(recorded && { recorded }) };
    const answer = await db
      .actStep(of.id, of.token, act, only(told, events))
      .then((result) => result.answer, kindOf);
    assert.equal(answer, expected, said);
    if (expected === 'defect') {
      assert.equal(rowsOf(server, name, of), stands, said);
      assert.deepEqual(eventsOf(of), [], said);
    } else outcomes.push([said, ...outcomesOf(of)]);
  }
  assert.deepEqual(outcomes, [
    ['undefined finish 1', 'done'],
    ['undefined retry 1', 'done'],
    ['done finish 1', 'done'],
    ['done retry 1', 'done'],
    ['refused fail 0', 'refused'],
    ['failed retry 0', 'failed'],
    ['failed fail 0', 'failed'],
    ['nothing finish 0'],
    ['nothing retry 0'],
    ['nothing fail 0'],
  ]);

  // A word that is none of them, one that only looks like one, and an end that is none.
  const of = leased(server, name);
  const stands = rowsOf(server, name, of);
  for (const told of [
    { end: 'finish', recorded: 'Done' },
    { end: 'finish', recorded: null },
    { end: 'fail', recorded: 'toString' },
    { end: 'finish', recorded: ['done'] },
    { end: 'stop', recorded: 'nothing' },
    {},
  ]) {
    const work = only(told as unknown as StepEnd, 1);
    assert.equal(kindOf(await refused(db.actStep(of.id, of.token, act, work))), 'defect');
  }
  assert.equal(rowsOf(server, name, of), stands);
  assert.deepEqual(eventsOf(of), []);
});

test('actStep: the handler of the last failure writes its event, and has to [FR-P3-040, ADR-014, LD-200]', async () => {
  const of = leased(server, name, { failures: 2 });
  const answer = await db.actStep(
    of.id,
    of.token,
    act,
    async (tx) => {
      await add(tx, 'of a last failure');
      return only(waits, 1)(tx);
    },
    async (tx) => {
      await add(tx, 'of its handler');
      await tx.audit({ practice: a1 });
    },
  );
  assert.deepEqual(answer, { answer: 'failed', value: null });
  assert.deepEqual([notes('of a last failure'), notes('of its handler')], [1, 1]);
  assert.deepEqual(eventsOf(of), [seen, { ...seen, outcome: 'failed', practice: a1 }]);
  assert.equal(states(of), 'failed 3 of failed');

  // The work recorded nothing: what the handler does has an event all the same.
  const silent = leased(server, name, { failures: 2 });
  const stands = rowsOf(server, name, silent);
  const nothing = only({ ...waits, recorded: 'nothing' });
  const error = await refused(
    db.actStep(silent.id, silent.token, act, nothing, async (tx) => {
      await add(tx, 'of a silent handler');
    }),
  );
  assert.equal(kindOf(error), 'defect');
  assert.equal(notes('of a silent handler'), 0);
  assert.equal(rowsOf(server, name, silent), stands);
  await db.actStep(silent.id, silent.token, act, nothing, async (tx) => {
    await tx.audit();
  });
  assert.deepEqual([outcomesOf(silent), states(silent)], [['failed'], 'failed 3 of failed']);

  // One event of the transaction is enough, and with no handler none is asked for.
  const recorded = leased(server, name, { failures: 2 });
  const failed = only({ ...waits, recorded: 'failed' });
  await db.actStep(recorded.id, recorded.token, act, failed, () => Promise.resolve());
  assert.deepEqual([outcomesOf(recorded), states(recorded)], [['failed'], 'failed 3 of failed']);
  const alone = leased(server, name, { failures: 2 });
  await db.actStep(alone.id, alone.token, act, nothing);
  assert.deepEqual([outcomesOf(alone), states(alone)], [[], 'failed 3 of failed']);
  // It is not asked when the step only waits.
  const waiting = leased(server, name);
  const never = (): Promise<never> => assert.fail('the handler ran');
  assert.equal((await db.actStep(waiting.id, waiting.token, act, nothing, never)).answer, 'waits');
});

test('actStep: only a work that is recorded as done keeps what it wrote [FR-P3-004, ADR-014, LD-200]', async () => {
  for (const [told, answer, outcomes, stands] of [
    [{ end: 'fail', recorded: 'refused' }, 'failed', ['refused'], 'failed 3 of failed'],
    [{ end: 'fail', recorded: 'failed' }, 'failed', ['failed'], 'failed 3 of failed'],
    [{ ...waits, recorded: 'failed' }, 'waits', ['failed'], 'ready 1 of running'],
    [{ end: 'finish', recorded: 'nothing' }, 'job_done', [], 'of done'],
    [{ ...waits, recorded: 'nothing' }, 'waits', [], 'ready 1 of running'],
    [{ end: 'fail', recorded: 'nothing' }, 'failed', [], 'failed 3 of failed'],
  ] as const) {
    const said = `${told.recorded} with ${told.end}`;
    const of = leased(server, name);
    const result = await db.actStep(of.id, of.token, act, async (tx) => {
      await add(tx, said);
      // One that was kept in the work goes with the work.
      await tx.attempt((inner) => add(inner, said));
      return { value: said, ...told };
    });
    assert.deepEqual(result, { answer, value: said });
    assert.equal(notes(said), 0, said);
    assert.deepEqual([outcomesOf(of), states(of)], [outcomes, stands], said);
  }
  for (const [end, stands] of [
    [{ end: 'finish' }, 'of done'],
    [waits, 'ready 1 of running'],
  ] as const) {
    const of = leased(server, name);
    await db.actStep(of.id, of.token, act, async (tx) => {
      await add(tx, `done with ${end.end}`);
      return only({ ...end, recorded: 'done' }, 1)(tx);
    });
    assert.equal(notes(`done with ${end.end}`), 1);
    assert.deepEqual([outcomesOf(of), states(of)], [['done'], stands]);
  }

  // What the handler of the last failure wrote is kept, and what the work wrote is not.
  const last = leased(server, name, { failures: 2 });
  await db.actStep(
    last.id,
    last.token,
    act,
    async (tx) => {
      await add(tx, 'undone before the handler');
      return { value: null, ...waits, recorded: 'nothing' };
    },
    async (tx) => {
      assert.deepEqual(
        await tx.query("SELECT id FROM sample.note WHERE body = 'undone before the handler'"),
        [],
      );
      await add(tx, 'kept of the handler');
      await tx.audit();
    },
  );
  assert.deepEqual([notes('undone before the handler'), notes('kept of the handler')], [0, 1]);
  assert.deepEqual([outcomesOf(last), states(last)], [['failed'], 'failed 3 of failed']);
});

test('actStep: the locks of a work that is kept are held for the handler, and those of one that is undone are not [ADR-055]', async () => {
  /** Whether another transaction may have the row now: it does not wait for it. */
  const isFree = async (table: string, id: string): Promise<boolean> => {
    const client = new Client({ connectionString: server.url(name) });
    await client.connect();
    try {
      await client.query(`SELECT FROM ${table} WHERE id = '${id}' FOR UPDATE NOWAIT`);
      return true;
    } catch (error) {
      assert.equal((error as { code?: string }).code, '55P03');
      return false;
    } finally {
      await client.end();
    }
  };
  // The handler asks for place 3, and the work took place 5.
  const during = (recorded: StepRecord, isHeld: boolean): { of: Step; ran: Promise<unknown> } => {
    const of = leased(server, name, { failures: 2 });
    const ran = db.actStep(
      of.id,
      of.token,
      act,
      async (tx) => {
        await tx.takeLocks([{ table: 'sample.item', ids: [item1] }]);
        assert.equal(await isFree('sample.item', item1), false);
        return only({ ...waits, recorded }, recorded === 'done' ? 1 : 0)(tx);
      },
      async (tx) => {
        assert.equal(await isFree('sample.item', item1), !isHeld);
        await tx.takeLocks([{ table: 'sample.note', ids: [note1] }]);
        assert.equal(await isFree('sample.note', note1), false);
        await tx.audit();
      },
    );
    return { of, ran };
  };
  const kept = during('done', true);
  assert.match(String(await refused(kept.ran)), /locks are taken in ascending place/);
  assert.deepEqual(eventsOf(kept.of), []);
  for (const [recorded, outcomes] of [
    ['failed', ['failed', 'failed']],
    ['nothing', ['failed']],
  ] as const) {
    const undone = during(recorded, false);
    await undone.ran;
    assert.deepEqual([outcomesOf(undone.of), states(undone.of)], [outcomes, 'failed 3 of failed']);
  }
});

test('actStep: work that throws, or whose lease is lost, leaves no event [FR-P3-004, ADR-014]', async () => {
  const stop = new Error('the work stops');
  const of = leased(server, name);
  const stands = rowsOf(server, name, of);
  const thrown = await refused(
    db.actStep(of.id, of.token, act, async (tx) => {
      await add(tx, 'before the work stops');
      await tx.audit();
      throw stop;
    }),
  );
  assert.equal(thrown, stop);
  // A practice that is not one of the job: refused as in an act, and the step is undone.
  const outside = await refused(
    db.actStep(of.id, of.token, act, async (tx) => {
      await tx.audit();
      await tx.audit({ practice: a2 }).catch(() => undefined);
      return { value: null, end: 'finish' };
    }),
  );
  assert.equal(kindOf(outside), 'defect');
  const lost = await db.actStep(of.id, of.token, act, async (tx) => {
    await tx.audit();
    await tx.query('SELECT sample.take_away($1)', [of.id]);
    return { value: null, end: 'finish' };
  });
  assert.deepEqual(lost, { answer: 'gone' });
  assert.equal(notes('before the work stops'), 0);
  assert.deepEqual(eventsOf(of), []);
  assert.equal(rowsOf(server, name, of), stands);

  // A step that does not open runs nothing, and nothing is recorded of it.
  const never = (): never => assert.fail('it ran');
  const before = allEvents();
  const noAct = [undefined, null, {}, { action: '' }, { action: 7 }];
  for (const unsaid of [
    ...noAct,
    ...noAct.map((one) => () => one),
    // One that answers later has said nothing when the work begins.
    () => Promise.resolve(act),
  ]) {
    const nothing = (): Promise<never> => assert.fail('the work ran');
    const error = await refused(db.actStep(of.id, of.token, unsaid as unknown as Act, nothing));
    assert.ok(error instanceof TypeError, String(error));
  }
  assert.equal(rowsOf(server, name, of), stands);
  assert.deepEqual(await db.actStep(uuid('ff'), of.token, never, never), { answer: 'gone' });
  assert.equal(allEvents(), before);
});

test('actStep: the work names neither the job nor the person nor the outcome of its event [ADR-002, LD-200]', async () => {
  const [of, other] = [leased(server, name), leased(server, name, { person: adminA })];
  const given = {
    action: 'note.add',
    subject: { practice: a1, record: { type: 'note', id: note1 } },
  };
  const change = (tx: ActStepTransaction): void => {
    Object.assign(tx.principal, { jobId: other.job, accountId: adminA, firmId: firmB });
    given.action = 'note.other';
    given.subject.record.id = uuid('18');
  };
  const smuggled = {
    pageNumber: 2,
    job: other.job,
    jobId: other.job,
    sessionId: uuid('e1'),
    outcome: 'refused',
    action: 'note.other',
  };
  await db.actStep(of.id, of.token, given, async (tx) => {
    change(tx);
    await tx.audit(smuggled);
    for (const on of [tx.query, (text: string) => tx.attempt((inner) => inner.query(text))]) {
      assert.match(
        String(
          await refused(on(`SELECT platform.audit_append('note.add', 'done', job => '${of.job}')`)),
        ),
        /may not hold platform\.audit_append/,
      );
    }
    assert.match(String(await refused(tx.query('SELECT queue.step_finish()'))), /may not hold/);
    return { value: null, ...waits };
  });
  assert.deepEqual([eventsOf(of), eventsOf(other)], [[seen], []]);

  // Nor in the event that the package writes for it.
  const again = taken(server, name, of);
  assert.ok(again);
  given.action = 'note.add';
  given.subject.record.id = note1;
  await db.actStep(again.id, again.token, given, (tx) => {
    change(tx);
    return Promise.resolve({ value: null, end: 'fail', recorded: 'refused' });
  });
  assert.deepEqual(eventsOf(of).slice(1), [
    { ...seen, outcome: 'refused', practice: a1, record: note1 },
  ]);
  assert.deepEqual(eventsOf(other), []);
});

test('actStep: what is acted on may be said from the row of the opener [ADR-014, LD-200]', async () => {
  const of = leased(server, name);
  const order: string[] = [];
  const answer = await db.actStep(
    of.id,
    of.token,
    (principal) => {
      order.push('act');
      assert.deepEqual(
        [principal.stepId, principal.jobId, principal.purpose],
        [of.id, of.job, 'sample.run_notes'],
      );
      // What it does to the row changes nothing of the event.
      principal.jobId = uuid('99');
      return { action: 'note.other', subject: { practice: principal.practices[0] ?? '' } };
    },
    () => {
      order.push('work');
      return Promise.resolve({ value: null, end: 'fail', recorded: 'refused' });
    },
  );
  assert.deepEqual([answer.answer, order], ['failed', ['act', 'work']]);
  assert.deepEqual(eventsOf(of), [
    { ...seen, action: 'note.other', outcome: 'refused', practice: a1 },
  ]);

  const stop = new Error('no operation has this name');
  const unknown = leased(server, name);
  const stands = rowsOf(server, name, unknown);
  const never = (): Promise<never> => assert.fail('the work ran');
  assert.equal(
    await refused(
      db.actStep(
        unknown.id,
        unknown.token,
        () => {
          throw stop;
        },
        never,
      ),
    ),
    stop,
  );
  assert.equal(rowsOf(server, name, unknown), stands);
  // The connection went back clean, and the step runs again.
  assert.equal(
    (await db.actStep(unknown.id, unknown.token, () => act, only({ end: 'finish' }, 1))).answer,
    'job_done',
  );
});

test('actStep: the events of two firms are each of their own firm and job [FR-P2-001, SR-P2-006]', async () => {
  const [ofA, ofB] = [
    leased(server, name),
    leased(server, name, { person: adminB, practices: [b1] }),
  ];
  for (const one of [ofA, ofB, leased(server, name)]) {
    await db.actStep(one.id, one.token, act, async (tx) => {
      await tx.audit();
      // Nobody that logs in reads an event, of whichever firm.
      const error = await refused(tx.attempt((inner) => inner.query('SELECT id FROM audit.event')));
      assert.equal(kindOf(error), 'denied');
      return { value: null, end: 'finish' };
    });
  }
  const firmsOf = ({ job }: Step): string =>
    sql(`SELECT string_agg(firm_id::text, ' ') FROM audit.event WHERE job_id = '${job}'`);
  assert.deepEqual([firmsOf(ofA), firmsOf(ofB)], [firmA, firmB]);
  assert.deepEqual([eventsOf(ofA), eventsOf(ofB)], [[seen], [{ ...seen, person: adminB }]]);
  assert.equal(
    sql(`SELECT count(*) FROM audit.event e JOIN identity.job j ON j.id = e.job_id
          WHERE j.firm_id <> e.firm_id`),
    '0',
  );
});

test('actStep: a step whose job a sibling has ended meanwhile writes its event [ADR-014, LD-195]', async () => {
  const [first, second] = queued(server, name, { count: 2 });
  assert.ok(first && second);
  const both = server
    .sql(
      name,
      `SELECT t.id || ' ' || encode(t.token, 'hex') FROM queue.take('normal', 'none', '{sample.kind}', 100, 1000) AS t
        WHERE t.job = '${first.job}' ORDER BY t.id`,
    )
    .split('\n')
    .map((row) => row.split(' '));
  const tokenFor = ({ id }: Step): Buffer =>
    Buffer.from(both.find(([one]) => one === id)?.[1] ?? '', 'hex');
  const answer = await db.actStep(first.id, tokenFor(first), act, async (tx) => {
    const sibling = await db.inStep(second.id, tokenFor(second), () =>
      Promise.resolve({ value: null, end: 'fail' }),
    );
    assert.equal(sibling.answer, 'failed');
    assert.equal(sql(`SELECT state FROM identity.job WHERE id = '${first.job}'`), 'failed');
    await tx.audit();
    return { value: null, end: 'finish' };
  });
  assert.equal(answer.answer, 'finished');
  assert.deepEqual(eventsOf(first), [seen]);
  assert.equal(states(first), 'of failed');
});
