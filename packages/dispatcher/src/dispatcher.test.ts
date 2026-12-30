import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { defineAction, rows, type Operation, type Registry } from '@rcm/catalogue';
import {
  DatabaseError,
  openDatabase,
  Refused,
  type ActTransaction,
  type Database,
  type DatabaseOptions,
  type Transaction,
} from '@rcm/data';
import { createLogger, type Logger } from '@rcm/logger';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import * as z from 'zod';
import {
  dispatcher,
  RefusedWith,
  unrecordedTo,
  type Call,
  type Dispatcher,
  type HandlerContext,
  type RefusalAnswer,
  type Result,
} from './index.ts';
import { lossy } from './test-support/lossy.ts';
import {
  a1,
  a2,
  b1,
  c1,
  fixture,
  noNote,
  note1,
  note2,
  noteOfA2,
  noteOfB1,
  people,
  tokenOf,
  type Person,
} from './test-support/product.ts';
import {
  addNote,
  noteAdd,
  noteList,
  noteRead,
  readNote,
  registryOf,
  registryWith,
  type AddInput,
  type ReadInput,
} from './test-support/samples.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
let db: Database;
/** Every database this file opened, to close them at the end. */
const opened: Database[] = [];
after(async () => {
  await Promise.all(opened.map((database) => database.end()));
  server.stop();
});

/** Every line that any run of this file wrote. */
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));
/** Every text the calls of this file brought in, and every message that was thrown. */
const brought = new Set<string>();

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `${fixture}
     -- A deadlock is found while its two parties still wait for each other.
     ALTER ROLE rcm_application IN DATABASE ${name} SET deadlock_timeout = '50ms';
     ALTER ROLE rcm_application IN DATABASE ${name} SET lock_timeout = '3s';`,
  );
  await bringRows(server, name, rows(registryOf(noteRead, noteAdd, noteList)));
  pooler = await productPooler(server);
  db = database(3);
});
function database(connections: number, more: Partial<DatabaseOptions> = {}): Database {
  const made = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables: [...tables, { name: 'sample.note', lockPlace: { place: 3, within: 0 } }],
    connections,
    onUnrecorded: unrecordedTo(logger),
    ...more,
  });
  opened.push(made);
  return made;
}

/** What a test changes of a sample operation. */
type Change = Partial<Record<Exclude<keyof Operation, 'handler'>, unknown>>;

/** How often a dispatcher opened a transaction, on the database it stands for. */
interface Watched {
  on: Database;
  counts: { act: number; inScope: number };
}
function watched(on: Database = db): Watched {
  const counts = { act: 0, inScope: 0 };
  return {
    counts,
    on: {
      act: (token, act, work) => {
        counts.act += 1;
        return on.act(token, act, work);
      },
      inScope: (token, work) => {
        counts.inScope += 1;
        return on.inScope(token, work);
      },
      reachable: (limit) => on.reachable(limit),
      reach: (limit) => on.reach(limit),
      end: () => on.end(),
    },
  };
}

interface Sample {
  dispatch: Dispatcher['dispatch'];
  /** How often the handler ran. */
  ran: () => number;
  counts: Watched['counts'];
  /** Its events, oldest first. */
  events: () => Event[];
  /** The further values of its events, oldest first. */
  details: () => unknown[];
  /** The lines the last call wrote. */
  said: () => Record<string, unknown>[];
}

/** One release after the other: the migration login has two connections. */
let releases = Promise.resolve();
const bringNext = (registry: Registry): Promise<void> =>
  (releases = releases.then(() => bringRows(server, name, rows(registry))));

let made = 0;
/** A dispatcher of one operation: a sample, changed, with an audit action of its own. */
function sample(
  base: Pick<Operation, 'name' | 'kind' | 'audit' | 'idempotency'>,
  handler: (input: never, context: HandlerContext) => unknown,
  change: Change = {},
  on: Database = db,
): Sample {
  let action = '';
  if ('action' in base.audit) {
    made += 1;
    action = `note.case_${String(made)}`;
  }
  const own = action === '' ? base.audit : { action };
  const audit = (change.audit ?? own) as Operation['audit'];
  const actions =
    'action' in audit
      ? [
          defineAction({
            code: audit.action,
            class: base.kind === 'read' ? 'view' : 'change',
            // The action of a change that has a key lists what the event of a replay says.
            detailKeys: base.idempotency === 'client_key' ? ['replay'] : [],
          }),
        ]
      : [];
  let runs = 0;
  const registry = registryWith(actions, {
    ...base,
    ...change,
    audit,
    handler: (input: never, context: HandlerContext) => {
      runs += 1;
      return handler(input, context);
    },
  });
  // An action that a test gives instead is one that the database does not know.
  // The others are brought in as a release does, before the first call.
  let brings: Promise<void> | null = null;
  const isThere = (): Promise<void> =>
    (brings ??= audit === own ? bringNext(registry) : Promise.resolve());
  const { on: database, counts } = watched(on);
  const { dispatch } = dispatcher({ registry, database, logger });
  let from = 0;
  return {
    dispatch: async (call) => {
      from = lines.length;
      noted(call);
      await isThere();
      return dispatch(call);
    },
    ran: () => runs,
    counts,
    events: () => events(action),
    details: () => detailsOf(action),
    said: () => lines.slice(from).map(shortOf),
  };
}

/** A line without what every line has, and an error of it as its class alone. */
function shortOf(line: string): Record<string, unknown> {
  const { time, service, build, error, ...rest } = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual([typeof time, service, build], ['string', 'test', 'dev']);
  return error === undefined ? rest : { ...rest, error: (error as { class: string }).class };
}

/** Keeps every text of a call, to look for it in the log. */
function noted(value: unknown): void {
  if (typeof value === 'string') brought.add(value);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      // The kind of the caller is a word of our own list, and a registry is no input.
      if (key !== 'caller' && key !== 'registry') noted(field.value);
    }
  }
}
/** A message that no result and no line may hold. */
function secret(text: string): string {
  brought.add(text);
  return text;
}

interface Event {
  outcome: string;
  session: string | null;
  practice: string | null;
  record: string | null;
  address: string | null;
  country: string | null;
  roles: string[] | null;
}
const events = (action: string): Event[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_object(
                'outcome', e.outcome, 'session', e.session_id, 'practice', e.practice_id,
                'record', r.subject_id, 'address', host(e.source_address),
                'country', e.country, 'roles', e.actor_roles) ORDER BY e.id), '[]')
         FROM audit.event e
         LEFT JOIN audit.identity_record r
           ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
        WHERE e.action = '${action}'`,
    ),
  ) as Event[];
const detailsOf = (action: string): unknown[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(detail ORDER BY id), '[]') FROM audit.event WHERE action = '${action}'`,
    ),
  ) as unknown[];
const outcomes = (of: Sample): string[] => of.events().map(({ outcome }) => outcome);
const allEvents = (): number => Number(server.sql(name, 'SELECT count(*) FROM audit.event'));
const notes = (body: string): number =>
  Number(server.sql(name, `SELECT count(*) FROM sample.note WHERE body = '${body}'`));

/** A refusal past the types, which a handler may try to make of any value. */
const refusedWith = (answer: unknown): RefusedWith => new RefusedWith(answer as RefusalAnswer);

/** A call that is right for `noteRead`, with these fields changed. */
const reading = (change: Partial<Record<keyof Call, unknown>> = {}): Call =>
  ({
    name: 'sample.note_read',
    caller: 'session',
    token: tokenOf('worker'),
    input: { practice_id: a1, note_id: note1 },
    ...change,
  }) as Call;
const adding = (body: string, change: Partial<Record<keyof Call, unknown>> = {}): Call =>
  ({
    name: 'sample.note_add',
    caller: 'session',
    token: tokenOf('worker'),
    input: { practice_id: a1, body },
    key: randomUUID(),
    ...change,
  }) as Call;
const listing = (change: Partial<Record<keyof Call, unknown>> = {}): Call =>
  reading({ name: 'sample.note_list', input: { practice_id: a1 }, ...change });

const read = (change?: Change, on?: Database): Sample =>
  sample(noteRead, noteRead.handler, change, on);
const add = (change?: Change, on?: Database): Sample =>
  sample(noteAdd, noteAdd.handler, change, on);
const list = (change?: Change, on?: Database): Sample =>
  sample(noteList, noteList.handler, change, on);

const firstNote: Result = { answer: 'ok', output: { id: note1, body: 'the first note' } };
const trap = (): never => {
  throw new Error(secret('this cannot be read'));
};

test('dispatch: a call passes each step in order, and the first refusal answers [ADR-006]', async () => {
  // One operation whose every step can be made to fail, and a call that fails them all.
  // Each round puts right the step that answered.
  const wrong = new Set(['target', 'handler', 'output']);
  const said = new Error(secret('the handler of the order failed'));
  const of = sample(
    noteAdd,
    async (input: AddInput, context) => {
      if (wrong.has('handler')) throw said;
      const row = await addNote(input, context);
      await context.audit();
      return wrong.has('output') ? { id: 'no uuid' } : row;
    },
    {
      target: ({ practice_id }: AddInput) => {
        if (wrong.has('target')) throw new Error(secret('the target of the order failed'));
        return { practices: [practice_id] };
      },
    },
  );
  let call: Partial<Record<keyof Call, unknown>> = {
    name: 'sample.nothing',
    caller: 'job',
    token: tokenOf('nobody'),
    input: { practice_id: a2, body: 7 },
    key: 'no key',
  };
  const input = { practice_id: a2, body: 'the note of the order' };
  const steps: [string, Result, number, number, () => void][] = [
    ['find', { answer: 'not_found' }, 0, 0, () => (call.name = 'sample.note_add')],
    ['caller', { answer: 'not_found' }, 0, 0, () => (call.caller = 'session')],
    // Before what follows, which says something of the operation.
    ['session', { answer: 'signed_out' }, 0, 0, () => (call.token = tokenOf('visitor'))],
    [
      'input',
      { answer: 'invalid_input', fields: ['body'] },
      0,
      0,
      () => (call = { ...call, input }),
    ],
    ['key', { answer: 'key_missing' }, 0, 0, () => (call.key = randomUUID())],
    ['target', { answer: 'failed' }, 0, 0, () => wrong.delete('target')],
    ['permission', { answer: 'refused' }, 0, 1, () => (call.token = tokenOf('worker'))],
    ['scope', { answer: 'not_found' }, 0, 1, () => (call.input = { ...input, practice_id: a1 })],
    ['handler', { answer: 'failed' }, 1, 1, () => wrong.delete('handler')],
    ['output', { answer: 'failed' }, 1, 1, () => wrong.delete('output')],
  ];
  assert.equal(steps.length, 10);
  for (const [step, result, ran, acts, right] of steps) {
    const before = { ran: of.ran(), act: of.counts.act };
    assert.deepEqual(await of.dispatch(call as unknown as Call), result, step);
    assert.deepEqual([of.ran() - before.ran, of.counts.act - before.act], [ran, acts], step);
    assert.equal(notes(input.body), 0, step);
    right();
  }
  const last = await of.dispatch(call as unknown as Call);
  assert.equal(last.answer, 'ok');
  assert.equal(notes(input.body), 1);
  assert.deepEqual(outcomes(of), ['refused', 'refused', 'failed', 'failed', 'done']);
  // The session, the input and the key; none for the caller who is no session.
  assert.equal(of.counts.inScope, 3);
});

test('dispatch: a good read and a good change answer with what they did [ADR-006]', async () => {
  const reads = read();
  assert.deepEqual(await reads.dispatch(reading()), firstNote);
  // A read asks for no key, and one that comes is not looked at.
  assert.deepEqual(await reads.dispatch(reading({ key: 'no key' })), firstNote);
  assert.deepEqual([reads.ran(), reads.counts], [2, { act: 2, inScope: 0 }]);
  assert.deepEqual(outcomes(reads), ['done', 'done']);
  assert.deepEqual(reads.said(), []);

  const adds = add();
  const answer = await adds.dispatch(adding('a good change'));
  assert.ok('output' in answer);
  const { id } = answer.output as { id: string };
  assert.deepEqual(answer, { answer: 'ok', output: { id } });
  assert.equal(
    server.sql(
      name,
      `SELECT practice_id FROM sample.note WHERE id = '${id}' AND body = 'a good change'`,
    ),
    a1,
  );
  assert.deepEqual([adds.ran(), outcomes(adds)], [1, ['done']]);
  assert.deepEqual(adds.said(), []);

  // An entry that declares no event runs without an act, and leaves none.
  const lists = list();
  const before = allEvents();
  const { counts } = lists;
  const result = await lists.dispatch(listing());
  assert.ok('output' in result);
  assert.ok((result.output as { ids: string[] }).ids.includes(note1));
  assert.deepEqual([lists.ran(), counts], [1, { act: 0, inScope: 1 }]);
  assert.equal(allEvents(), before);
});

test('dispatch: a name that is of no operation runs nothing [ADR-006]', async () => {
  const of = read();
  const names = [
    'sample.other',
    '__proto__',
    'constructor',
    'toString',
    '',
    'x'.repeat(10_000),
    ' sample.note_read',
    undefined,
    null,
    7,
    ['sample.note_read'],
    { toString: () => 'sample.note_read' },
  ];
  for (const given of names) {
    assert.deepEqual(await of.dispatch(reading({ name: given })), { answer: 'not_found' });
    assert.deepEqual(of.said(), []);
  }
  for (const caller of ['job', 'agent', '', 'nobody', 'Session', undefined, null, ['session']]) {
    assert.deepEqual(await of.dispatch(reading({ caller })), { answer: 'not_found' });
    assert.deepEqual(of.said(), []);
  }
  // Opened once for each name, to see that there is a session, and never for another caller.
  assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: names.length }]);
});

test('dispatch: what does not fit the input is refused, and the output holds only its fields [ADR-006]', async () => {
  const of = read();
  const good = { practice_id: a1, note_id: note1 };
  const wrong: [string, unknown, string[]][] = [
    ['a field left out', { practice_id: a1 }, ['note_id']],
    ['an unknown field', { ...good, invented_field: 'x' }, []],
    ['a field that names the caller', { ...good, firm_id: people.worker.firm }, []],
    ['a wrong type', { ...good, note_id: 7 }, ['note_id']],
    ['two problems, sorted', {}, ['note_id', 'practice_id']],
    ['an empty text for an identifier', { ...good, note_id: '' }, ['note_id']],
    ['null', null, []],
    ['nothing', undefined, []],
    ['a text', JSON.stringify(good), []],
    ['a list', [good], []],
    ['a function in it', { ...good, note_id: () => note1 }, []],
    [
      'a field that cannot be read',
      Object.defineProperty({ ...good }, 'note_id', { get: trap }),
      [],
    ],
  ];
  for (const [what, input, fields] of wrong) {
    const result = await of.dispatch(reading({ input }));
    assert.deepEqual(result, { answer: 'invalid_input', fields }, what);
    assert.deepEqual(of.said(), [], what);
  }

  // Each path once, at most twenty, and nothing of what was sent in them.
  const line = z.strictObject({
    code: z.enum(['a', 'b']),
    note: z.string().min(2).startsWith('n'),
  });
  const lined = sample(noteList, () => ({ ids: [] }), {
    input: z.strictObject({ practice_id: z.uuid(), lines: z.array(line) }),
  });
  const sent = (lines: unknown[]): Call => listing({ input: { practice_id: a1, lines } });
  assert.deepEqual(
    await lined.dispatch(
      sent([
        { code: 'a', note: 'x' },
        { code: 'invented code', note: 'no', invented: 1 },
      ]),
    ),
    { answer: 'invalid_input', fields: ['lines.0.note', 'lines.1', 'lines.1.code'] },
  );
  const many = await lined.dispatch(
    sent(Array.from({ length: 50 }, () => ({ code: 'q', note: 5 }))),
  );
  assert.deepEqual(many, {
    answer: 'invalid_input',
    fields: [0, 1, 10, 11, 12, 13, 14, 15, 16, 17].flatMap((index) => [
      `lines.${String(index)}.code`,
      `lines.${String(index)}.note`,
    ]),
  });
  assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: wrong.length }]);
  assert.deepEqual([lined.ran(), lined.counts], [0, { act: 0, inScope: 2 }]);

  // `firstNote` has no `practice_id`, which the handler returned. Nor is one inside let out.
  assert.deepEqual(await of.dispatch(reading()), firstNote);
  const deep = sample(noteList, () => ({ rows: [{ id: note1, hidden: 1 }], hidden: 2 }), {
    output: z.object({ rows: z.array(z.object({ id: z.uuid() })) }),
  });
  assert.deepEqual(await deep.dispatch(listing()), {
    answer: 'ok',
    output: { rows: [{ id: note1 }] },
  });

  // An output that does not fit undoes the act, and says nothing of itself.
  for (const output of [{ id: 'no uuid' }, {}, null, undefined, 'a text']) {
    const misfit = sample(noteAdd, async (input: AddInput, context) => {
      await addNote(input, context);
      await context.audit();
      return output;
    });
    assert.deepEqual(await misfit.dispatch(adding('an output that does not fit')), {
      answer: 'failed',
    });
    assert.equal(notes('an output that does not fit'), 0);
    assert.deepEqual(outcomes(misfit), ['failed']);
  }
});

test('dispatch: a change without its key is refused before its act is opened [ADR-040]', async () => {
  const of = add();
  const key = randomUUID();
  const wrong = [
    undefined,
    null,
    '',
    'no key',
    // The first digits are letters, so that small and capital differ.
    'ABCDEF01-0000-4000-8000-000000000001',
    `${key}\n`,
    ` ${key}`,
    key.replaceAll('-', ''),
    [key],
  ];
  for (const given of wrong) {
    const call = adding('a change without a key', { key: given });
    assert.deepEqual(await of.dispatch(call), { answer: 'key_missing' });
    assert.deepEqual(of.said(), [
      { level: 'warn', code: 'operation.refused', op: 'sample.note_add', answer: 'key_missing' },
    ]);
  }
  const without = adding('a change without a key');
  delete without.key;
  assert.deepEqual(await of.dispatch(without), { answer: 'key_missing' });
  assert.deepEqual(
    [of.ran(), of.counts, of.events()],
    [0, { act: 0, inScope: wrong.length + 1 }, []],
  );

  // With one it runs.
  assert.equal((await of.dispatch(adding('a change with a key', { key }))).answer, 'ok');
  assert.equal(notes('a change with a key'), 1);
});

/** Each refusal that `authorize` gives inside the transaction, by its reason. */
const refusals: {
  reason: string;
  answer: RefusalAnswer;
  who: Person;
  practice: string;
  /** Whether the event may name the practice: whether the caller holds it. */
  isHeld: boolean;
  change?: Change;
}[] = [
  { reason: 'permission', answer: 'refused', who: 'visitor', practice: a1, isHeld: true },
  { reason: 'scope', answer: 'not_found', who: 'worker', practice: a2, isHeld: false },
  { reason: 'firm_state', answer: 'firm_state', who: 'suspended', practice: c1, isHeld: true },
  {
    reason: 'freshness',
    answer: 'reauthenticate',
    who: 'worker',
    practice: a1,
    isHeld: true,
    change: { freshness: 'recent' },
  },
];

test('dispatch: a handler never runs for a caller that authorize refuses [FR-P2-020]', async () => {
  for (const { reason, answer, who, practice, change } of refusals) {
    for (const [of, call] of [
      [read(change), reading({ input: { practice_id: practice, note_id: note1 } })],
      [
        add(change),
        adding('never written', { input: { practice_id: practice, body: 'never written' } }),
      ],
      [list(change), listing({ input: { practice_id: practice } })],
    ] as const) {
      const result = await of.dispatch({ ...call, token: tokenOf(who) });
      assert.deepEqual(result, { answer }, `${call.name} ${reason}`);
      assert.equal(of.ran(), 0);
      // The check and the refusal are of the one transaction of the call.
      assert.equal(of.counts.act + of.counts.inScope, 1);
      assert.deepEqual(of.said(), [
        { level: 'warn', code: 'operation.refused', op: call.name, answer, reason },
      ]);
    }
  }
  assert.equal(notes('never written'), 0);

  // A caller the entry does not name comes no further than the door.
  const forJobs = read({ callers: ['job', 'operator'] });
  assert.deepEqual(await forJobs.dispatch(reading()), { answer: 'not_found' });
  assert.deepEqual([forJobs.ran(), forJobs.counts], [0, { act: 0, inScope: 1 }]);

  // Whom it lets through runs, and the handler sees the person that was checked.
  let seen: HandlerContext['principal'] | undefined;
  let session: HandlerContext['session'];
  const allowed = sample(noteRead, async (input: ReadInput, context) => {
    seen = context.principal;
    ({ session } = context);
    await context.audit();
    return readNote(input, context);
  });
  assert.deepEqual(await allowed.dispatch(reading()), firstNote);
  assert.ok(seen && session);
  assert.deepEqual([seen.accountId, seen.practices], [people.worker.account, [a1]]);
  for (const held of [
    seen,
    seen.practices,
    session,
    session.abroadPractices,
    seen.permissions,
    ...seen.permissions,
  ]) {
    assert.ok(Object.isFrozen(held));
  }
});

test('dispatch: whom authorize lets through once is asked again before a second run [FR-P2-020]', async () => {
  const of = sample(noteRead, () => {
    server.sql(
      name,
      `DELETE FROM identity.practice_assignment WHERE account_id = '${people.leaver.account}'`,
    );
    return Promise.reject(new DatabaseError('deadlock'));
  });
  const result = await of.dispatch(reading({ token: tokenOf('leaver') }));
  assert.deepEqual(result, { answer: 'not_found' });
  assert.deepEqual([of.ran(), of.counts.act], [1, 2]);
  assert.deepEqual(outcomes(of), ['failed', 'refused']);
  assert.equal(of.said()[1]?.reason, 'scope');
});

test('dispatch: the principal cannot be changed by the handler [FR-P2-020]', async () => {
  const seen: unknown[] = [];
  const of = sample(noteRead, async (input: ReadInput, context) => {
    const { principal, session } = context;
    assert.ok(session);
    const { lastAuthenticatedAt } = session;
    const at = lastAuthenticatedAt.getTime();
    lastAuthenticatedAt.setTime(0);
    await context.attempt((inner) => {
      seen.push(inner.principal === principal, inner.session?.lastAuthenticatedAt.getTime() === at);
      return Promise.resolve();
    });
    seen.push(session.lastAuthenticatedAt.getTime() === at, at > 0);
    for (const change of [
      () => (principal.practices as string[]).push(a2),
      () => (principal.permissions as unknown[]).pop(),
      () => Object.assign(principal.permissions[0] ?? {}, { mark: 'firm' }),
      () => Object.assign(principal, { firmId: a2 }),
      () => Object.assign(session, { lastAuthenticatedAt: new Date(0) }),
    ]) {
      try {
        change();
        seen.push('changed');
      } catch (error) {
        seen.push(error instanceof TypeError);
      }
    }
    await context.audit();
    return readNote(input, context);
  });
  assert.deepEqual(await of.dispatch(reading()), firstNote);
  assert.deepEqual(seen, Array(9).fill(true));
});

test('dispatch: a key that nobody checks yet stops the call before anything is opened [ADR-040]', async () => {
  const [entry] = Object.values(registryOf(noteAdd).operations);
  assert.ok(entry);
  for (const [caller, idempotency] of [
    ['job', 'step_key'],
    ['agent', 'execution_key'],
  ] as const) {
    let ran = false;
    // Made by hand: the catalogue lets no entry in yet that names the agent.
    const operation: Operation = {
      ...entry,
      idempotency,
      callers: [caller],
      handler: () => {
        ran = true;
        return Promise.resolve({ id: note1 });
      },
    };
    const operations = { [operation.name]: operation };
    const registry: Registry = { ok: true, operations, find: (of) => operations[of], actions: {} };
    const { on, counts } = watched();
    const { dispatch } = dispatcher({ registry, database: on, logger });
    for (const key of [undefined, randomUUID()]) {
      const from = lines.length;
      const call = adding('by a caller of its own key', { caller, key });
      noted(call);
      assert.deepEqual(await dispatch(call), { answer: 'failed' });
      assert.deepEqual(lines.slice(from).map(shortOf), [
        {
          level: 'error',
          code: 'operation.failed',
          op: 'sample.note_add',
          answer: 'failed',
          error: 'Error',
        },
      ]);
    }
    assert.deepEqual([ran, counts], [false, { act: 0, inScope: 0 }], idempotency);
  }
});

test('dispatch: every name the catalogue takes is in the log as it is [ADR-006, ADR-044]', async () => {
  const parts = ['a', 'b1', 'a_', 'note_add', `x${'y'.repeat(31)}`];
  const twos = parts.flatMap((one) => parts.map((other) => `${one}.${other}`));
  const names = [
    ...twos,
    ...twos.flatMap((two) => parts.map((part) => `${two}.${part}`)),
    ...twos.slice(0, 10).flatMap((two) => parts.map((part) => `${two}.${part}.z9`)),
  ].filter((of) => of.length <= 63);
  names.push(`sample.${'n'.repeat(32)}`);
  assert.ok(names.length > 180, String(names.length));
  const written: string[] = [];
  const { dispatch } = dispatcher({
    registry: registryOf(...names.map((of) => ({ ...noteAdd, name: of }))),
    database: db,
    logger: createLogger({ service: 'test', build: 'dev' }, (line) => void written.push(line)),
  });
  // Without a key, so that each leaves its line and opens nothing.
  for (const of of names) await dispatch(adding('', { name: of, key: undefined }));
  assert.deepEqual(
    written.map((line) => (JSON.parse(line) as { op: unknown }).op),
    names,
  );
  assert.equal(written.join('').includes('dropped'), false);
});

test('dispatch: a token that opens nothing is signed out, and leaves nothing [ADR-006]', async () => {
  const before = allEvents();
  for (const [of, call] of [
    [read(), reading()],
    [add(), adding('by nobody')],
    [list(), listing()],
  ] as const) {
    for (const token of [tokenOf('nobody'), '', 'no token', undefined, null]) {
      assert.deepEqual(await of.dispatch({ ...call, token } as Call), { answer: 'signed_out' });
      assert.deepEqual(of.said(), []);
    }
    assert.equal(of.counts.act + of.counts.inScope, 5);
    assert.equal(of.ran(), 0);
  }
  assert.equal(allEvents(), before);
});

test('dispatch: who has no session learns nothing of the operations [SR-P2-030]', async () => {
  const [of, others] = [add(), read({ callers: ['job'] })];
  const keyless = adding('of nobody');
  delete keyless.key;
  const shapes: [string, Sample, Call, Result][] = [
    [
      'an unknown name',
      of,
      adding('of nobody', { name: 'sample.nothing' }),
      { answer: 'not_found' },
    ],
    ['a name for others', others, reading(), { answer: 'not_found' }],
    [
      'a wrong input',
      of,
      adding('of nobody', { input: { practice_id: a1 } }),
      { answer: 'invalid_input', fields: ['body'] },
    ],
    ['no key', of, keyless, { answer: 'key_missing' }],
  ];
  const before = allEvents();
  for (const token of [tokenOf('nobody'), '', 'no token']) {
    const good = adding('of nobody', { token });
    assert.deepEqual(await of.dispatch(good), { answer: 'signed_out' });
    for (const [what, on, call] of shapes) {
      const { inScope } = on.counts;
      assert.deepEqual(await on.dispatch({ ...call, token }), { answer: 'signed_out' }, what);
      assert.deepEqual([on.counts.inScope - inScope, on.said()], [1, []], what);
    }
  }
  // Who has one is told which it is, whatever it may do.
  for (const who of ['worker', 'visitor'] as const) {
    for (const [what, on, call, result] of shapes) {
      assert.deepEqual(await on.dispatch({ ...call, token: tokenOf(who) }), result, what);
    }
  }
  assert.deepEqual([allEvents(), notes('of nobody'), of.ran()], [before, 0, 0]);

  // Nor is it told by a session that could not be looked for.
  for (const [what, , call] of shapes) {
    const broken = {
      ...db,
      inScope: () => Promise.reject(new DatabaseError('busy')),
    } satisfies Database;
    const registry = registryOf(noteAdd, { ...noteRead, callers: ['job'] });
    const from = lines.length;
    const { dispatch } = dispatcher({ registry, database: broken, logger });
    assert.deepEqual(await dispatch(call), { answer: 'busy' }, what);
    const [said, ...more] = lines.slice(from).map(shortOf);
    assert.deepEqual([said?.code, said?.answer, more], ['operation.failed', 'busy', []], what);
    assert.equal('dropped' in (said ?? {}), false);
  }
});

test('dispatch: a record of another practice is answered as one that does not exist [SR-P2-030]', async () => {
  const of = read();
  const asked = async (who: Person, practice_id: string, note_id: string): Promise<Result> =>
    of.dispatch(reading({ token: tokenOf(who), input: { practice_id, note_id } }));

  const nothing = await asked('worker', a1, noNote);
  assert.deepEqual(nothing, { answer: 'not_found' });
  const others: Record<string, Result> = {
    'of a practice that is not assigned': await asked('worker', a2, noteOfA2),
    'of that practice, named under an assigned one': await asked('worker', a1, noteOfA2),
    'of another firm, by one who has every practice of his own': await asked(
      'manager',
      b1,
      noteOfB1,
    ),
    'of another firm, named under a practice of his own': await asked('manager', a1, noteOfB1),
    'of a practice that does not exist': await asked('manager', noNote, note1),
    'under a practice of another firm that is not there': await asked('manager', b1, noNote),
  };
  assert.equal(Object.keys(others).length, 6);
  for (const [what, result] of Object.entries(others)) assert.deepEqual(result, nothing, what);

  // They are there for those who may see them.
  assert.equal((await asked('manager', a2, noteOfA2)).answer, 'ok');

  // Of a list without an event, too: nothing to see is an empty list for both.
  const lists = list();
  const empty = await lists.dispatch(
    listing({ token: tokenOf('manager'), input: { practice_id: b1 } }),
  );
  assert.deepEqual(empty, { answer: 'ok', output: { ids: [] } });
  assert.deepEqual(
    await lists.dispatch(listing({ token: tokenOf('manager'), input: { practice_id: noNote } })),
    empty,
  );

  // Nor can a note be put where the caller does not see: the database refuses the row.
  const past = sample(noteAdd, (input: AddInput, context) =>
    addNote({ ...input, practice_id: a2 }, context),
  );
  assert.deepEqual(await past.dispatch(adding('put into another practice')), nothing);
  assert.equal(notes('put into another practice'), 0);
});

test('dispatch: an error anywhere before the handler runs nothing [SR-P2-050]', async () => {
  const failed: Result = { answer: 'failed' };
  // The target throws, or gives what no target is.
  const hole: unknown[] = [a1];
  hole[2] = a1;
  const targets: Record<string, unknown> = {
    'no target': null,
    nothing: undefined,
    'a text': 'firm',
    'no field': {},
    'firm that is not true': { firm: false },
    'the firm and practices': { firm: true, practices: [a1] },
    'the firm and no practices': { firm: true, practices: [], records: [] },
    'the firm and a record without its id': { firm: true, records: [{ type: 'account' }] },
    'practices that are no list': { practices: a1 },
    'a practice that is no text': { practices: [a1, 7] },
    'practices with a hole': { practices: hole },
    'records that are no list': { practices: [a1], records: { type: 'note', id: note1 } },
    'a record that is none': { practices: [a1], records: [null] },
    'a record without its type': { practices: [a1], records: [{ id: note1 }] },
    'a record without its id': { practices: [a1], records: [{ type: 'note' }] },
    'a promise': Promise.resolve({ practices: [a1] }),
  };
  for (const [what, target] of Object.entries(targets)) {
    const of = read({ target: () => target });
    assert.deepEqual(await of.dispatch(reading()), failed, what);
    assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: 0 }], what);
    const { error, ...line } = of.said()[0] ?? {};
    assert.match(String(error), /Error$/);
    assert.deepEqual(
      [of.said().length, line],
      [1, { level: 'error', code: 'operation.failed', op: 'sample.note_read', answer: 'failed' }],
      what,
    );
  }
  // Whatever it throws: an error that is made for a handler counts for nothing here.
  for (const thrown of [new Error(secret('the target failed')), new RefusedWith('conflict')]) {
    const of = read({
      target: () => {
        throw thrown;
      },
    });
    assert.deepEqual(await of.dispatch(reading()), failed);
    assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: 0 }]);
  }
  // A target that names no practice is of the right form and is nowhere.
  const nowhere = read({ target: () => ({ practices: [] }) });
  assert.deepEqual(await nowhere.dispatch(reading()), { answer: 'not_found' });
  assert.equal(nowhere.ran(), 0);
  // What the target reads twice is read once: the check and the event see one value.
  let asks = 0;
  const shifting = read({
    target: () => ({
      get practices() {
        asks += 1;
        return [asks === 1 ? a2 : a1];
      },
    }),
  });
  assert.deepEqual(await shifting.dispatch(reading()), { answer: 'not_found' });
  assert.deepEqual([shifting.ran(), asks], [0, 1]);

  // A target that is only promised is none, and its failing later is nobody's surprise.
  const unhandled: unknown[] = [];
  const count = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', count);
  const promises = [
    () => Promise.reject(new Error(secret('the promised target failed'))),
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error(secret('the promised target failed later'));
    },
  ];
  for (const target of promises) {
    const of = read({ target });
    assert.deepEqual(await of.dispatch(reading()), failed);
    assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: 0 }]);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  process.off('unhandledRejection', count);
  assert.deepEqual(unhandled, []);

  // A check of the input that throws, and an error of the check itself.
  const checked = read({
    input: z.strictObject({ practice_id: z.uuid(), note_id: z.uuid() }).refine(trap),
  });
  assert.deepEqual(await checked.dispatch(reading()), failed);
  assert.deepEqual([checked.ran(), checked.counts], [0, { act: 0, inScope: 0 }]);
  for (const [said, answer, reason] of [
    [{ practices: [7] }, 'refused', 'defect'],
    [{ practices: null }, 'refused', 'defect'],
    [{ permissions: null }, 'failed', undefined],
  ] as const) {
    /** The database as it is, but for what it says of the caller. */
    const strange = <Tx extends Transaction>(tx: Tx): Tx => ({
      ...tx,
      principal: { ...tx.principal, ...said },
    });
    const of = read(undefined, {
      ...db,
      act: (token, act, work) =>
        db.act(token, act, (tx: ActTransaction) => work(strange<ActTransaction>(tx))),
    });
    assert.deepEqual(await of.dispatch(reading()), { answer });
    assert.equal(of.ran(), 0);
    assert.equal(of.said()[0]?.reason, reason);
  }

  // A call that is none, or that cannot be read.
  const of = read();
  for (const call of [null, undefined, new Proxy({}, { get: trap })]) {
    assert.deepEqual(await of.dispatch(call as Call), failed);
    const [line, ...more] = of.said();
    assert.deepEqual([line?.code, line?.answer, more], ['operation.failed', 'failed', []]);
    assert.equal('op' in (line ?? {}), false);
  }
  for (const call of [{}, 7, 'a text', []]) {
    assert.deepEqual(await of.dispatch(call as unknown as Call), { answer: 'not_found' });
  }
  // A registry that fails, and a database that is not there any more.
  const broken = { ...registryOf(noteRead), find: trap } as Registry;
  assert.deepEqual(
    await dispatcher({ registry: broken, database: db, logger }).dispatch(reading()),
    failed,
  );
  const gone = database(1);
  await gone.end();
  assert.deepEqual(await read(undefined, gone).dispatch(reading()), failed);
  assert.deepEqual([of.ran(), of.counts], [0, { act: 0, inScope: 0 }]);
});

test('dispatch: an error of the handler is one word, and nothing it did is kept [SR-P2-050]', async () => {
  const rowsBefore = Number(server.sql(name, 'SELECT count(*) FROM sample.note'));
  const text = (what: string): string => secret(`an invented message of ${what}`);
  const kindOf = (kind: ConstructorParameters<typeof DatabaseError>[0]): DatabaseError =>
    new DatabaseError(kind);
  const thrown: [unknown, RefusalAnswer, string][] = [
    [new Error(text('an error')), 'failed', 'failed'],
    [text('a text'), 'failed', 'failed'],
    [undefined, 'failed', 'failed'],
    [null, 'failed', 'failed'],
    [{ answer: 'ok', output: text('an object') }, 'failed', 'failed'],
    [
      Object.assign(new Error(text('a lookalike')), { name: 'Refused', answer: 'not_found' }),
      'failed',
      'failed',
    ],
    [refusedWith('not_found'), 'not_found', 'refused'],
    [refusedWith('conflict'), 'conflict', 'refused'],
    [refusedWith('refused'), 'refused', 'refused'],
    [new Refused(text('a refusal')), 'refused', 'refused'],
    [kindOf('busy'), 'busy', 'failed'],
    [kindOf('timeout'), 'busy', 'failed'],
    [kindOf('serialization'), 'busy', 'failed'],
    [kindOf('reference'), 'conflict', 'failed'],
    [kindOf('defect'), 'failed', 'failed'],
    [kindOf('gone'), 'failed', 'failed'],
  ];
  for (const [error, answer, outcome] of thrown) {
    for (const isAtOnce of [false, true]) {
      const of = sample(noteAdd, (input: AddInput, context) => {
        if (isAtOnce) throw error;
        return addNote(input, context)
          .then(() => context.audit())
          .then(() => {
            throw error;
          });
      });
      assert.deepEqual(await of.dispatch(adding('written before the error')), { answer });
      assert.equal(of.ran(), 1);
      assert.deepEqual(outcomes(of), [outcome]);
      const [line, ...more] = of.said();
      const code = answer !== 'failed' && outcome === 'refused' ? 'refused' : 'failed';
      assert.deepEqual([line?.code, line?.answer, more], [`operation.${code}`, answer, []]);
      assert.equal(line?.op, 'sample.note_add');
      // Who said no does not matter: a refusal is no error of ours, and has no frames.
      assert.deepEqual(
        [line.level, 'error' in line],
        code === 'refused' ? ['warn', false] : ['error', true],
      );
    }
  }

  // Errors that the database itself gives.
  const given: [
    string,
    (input: AddInput, context: HandlerContext) => Promise<unknown>,
    RefusalAnswer,
  ][] = [
    [
      'unique',
      (input, context) => addNote({ ...input, body: 'the first note' }, context),
      'conflict',
    ],
    ['check', (input, context) => addNote({ ...input, body: '' }, context), 'conflict'],
    ['denied', (_, { query }) => query('SELECT * FROM identity.session'), 'not_found'],
    ['a statement of no sense', (_, { query }) => query('SELECT nothing_there'), 'failed'],
    ['a statement that is not sent', (_, { query }) => query('COMMIT'), 'failed'],
  ];
  for (const [what, work, answer] of given) {
    const of = sample(noteAdd, work);
    assert.deepEqual(await of.dispatch(adding('refused by the database')), { answer }, what);
    assert.deepEqual([of.ran(), outcomes(of)], [1, ['failed']], what);
    assert.equal(of.said()[0]?.code, 'operation.failed');
  }
  assert.equal(Number(server.sql(name, 'SELECT count(*) FROM sample.note')), rowsBefore);

  // The same on the way without an event.
  const plain = sample(noteList, () => Promise.reject(new Error(text('a list'))));
  assert.deepEqual(await plain.dispatch(listing()), { answer: 'failed' });
  const unreadable = new Proxy(new Error('x'), { get: trap, getPrototypeOf: trap });
  const strange = sample(noteList, () => Promise.reject(unreadable));
  assert.deepEqual(await strange.dispatch(listing()), { answer: 'failed' });
  const none = sample(noteList, () => Promise.reject(new RefusedWith('not_found')));
  assert.deepEqual(await none.dispatch(listing()), { answer: 'not_found' });
});

test('dispatch: a row that another call holds is answered as busy [SR-P2-050]', async () => {
  const rival = await holding(note1);
  const of = sample(noteAdd, (_, { takeLocks }) =>
    takeLocks([{ table: 'sample.note', ids: [note1] }]),
  );
  assert.deepEqual(await of.dispatch(adding('beside a held row')), { answer: 'busy' });
  assert.deepEqual([of.ran(), outcomes(of)], [1, ['failed']]);
  rival.free();
  await rival.over;
});

test('dispatch: what was done, refused or failed is in the audit trail [FR-P3-040]', async () => {
  const origin = { sourceAddress: '203.0.113.7', country: 'US' };
  const from = { address: '203.0.113.7', country: 'US' };
  for (const { who, practice, isHeld, change } of refusals) {
    const of = read(change);
    const input = { practice_id: practice, note_id: note1 };
    await of.dispatch(reading({ token: tokenOf(who), input, origin }));
    assert.deepEqual(of.events(), [
      {
        ...from,
        outcome: 'refused',
        session: people[who].session,
        // One that the caller does not hold is not named, nor what is in it.
        practice: isHeld ? practice : null,
        record: isHeld ? note1 : null,
        // Read again in the transaction of the event, and nothing for one who holds none.
        roles: people[who].hasRole ? ['note_keeper'] : null,
      },
    ]);
  }

  const { session } = people.worker;
  const roles = ['note_keeper'];
  const said = { ...from, session, practice: a1, record: note1, roles };
  const done = read();
  assert.deepEqual(await done.dispatch(reading({ origin })), firstNote);
  assert.deepEqual(done.events(), [{ ...said, outcome: 'done' }]);

  const failing = sample(noteRead, () => Promise.reject(new Error('x')));
  await failing.dispatch(reading({ origin }));
  assert.deepEqual(failing.events(), [{ ...said, outcome: 'failed' }]);
  const gone = read();
  await gone.dispatch(reading({ input: { practice_id: a1, note_id: noNote } }));
  assert.deepEqual(gone.events(), [
    {
      ...{
        outcome: 'refused',
        session,
        practice: a1,
        record: noNote,
        address: null,
        country: null,
      },
      roles,
    },
  ]);
  // Of the whole firm: an event without a practice, and here a refusal, since the
  // permission reaches the practices alone.
  const firm = read({ target: () => ({ firm: true }) });
  assert.deepEqual(await firm.dispatch(reading({ origin })), { answer: 'not_found' });
  assert.deepEqual(firm.events(), [{ ...said, outcome: 'refused', practice: null, record: null }]);

  // An act that writes no event is no act.
  const silent = sample(noteAdd, addNote);
  assert.deepEqual(await silent.dispatch(adding('without an event')), { answer: 'failed' });
  assert.equal(notes('without an event'), 0);
  assert.deepEqual(outcomes(silent), ['failed']);

  // An entry that declares none cannot write one, in an attempt either.
  const before = allEvents();
  for (const work of [
    (context: HandlerContext) => context.audit(),
    (context: HandlerContext) => context.attempt((inner) => inner.audit()),
  ]) {
    let why = '';
    const undeclared = sample(noteList, async (_, context) => {
      try {
        await work(context);
      } catch (error) {
        why = String(error);
        throw error;
      }
      return { ids: [] };
    });
    assert.deepEqual(await undeclared.dispatch(listing()), { answer: 'failed' });
    assert.match(why, /declares no audit action/);
  }
  assert.equal(allEvents(), before);

  // A refusal whose event cannot be written is a refusal all the same, and the log has both.
  const unlisted = read({ audit: { action: 'note.not_on_the_list' } });
  assert.deepEqual(await unlisted.dispatch(reading({ token: tokenOf('visitor') })), {
    answer: 'refused',
  });
  const refusedLine = { level: 'warn', op: 'sample.note_read', answer: 'refused' };
  assert.deepEqual(unlisted.said(), [
    {
      level: 'error',
      code: 'operation.unrecorded',
      op: 'note.not_on_the_list',
      error: 'DatabaseError',
    },
    { ...refusedLine, code: 'operation.refused', reason: 'permission' },
  ]);
});

test('dispatch: a refused, failed or replayed act on the firm names its record, and a done one what it says [FR-P3-003, FR-P3-040, LD-220]', async () => {
  const { account } = people.manager;
  const named = { type: 'account', id: account };
  /** The outcome, the practice and the record of each event. */
  const told = (of: Sample): unknown[] =>
    of.events().map(({ outcome, practice, record }) => [outcome, practice, record]);
  const target = () => ({ firm: true, records: [named, { type: 'account', id: noNote }] });

  // The permission reaches the practices alone.
  const refused = read({ target });
  assert.deepEqual(await refused.dispatch(reading()), { answer: 'not_found' });
  assert.deepEqual([refused.ran(), told(refused)], [0, [['refused', null, account]]]);

  // One that every session may run, so that the handler is come to.
  const open: Change = { target, permission: { none: 'own_session' } };
  const byHandler = sample(noteRead, () => Promise.reject(new RefusedWith('not_found')), open);
  assert.deepEqual(await byHandler.dispatch(reading()), { answer: 'not_found' });
  assert.deepEqual([byHandler.ran(), told(byHandler)], [1, [['refused', null, account]]]);
  const failing = sample(noteRead, () => Promise.reject(new Error('x')), open);
  assert.deepEqual(await failing.dispatch(reading()), { answer: 'failed' });
  assert.deepEqual([failing.ran(), told(failing)], [1, [['failed', null, account]]]);

  // What was done says its own handler, and the replay of it what the call was about.
  const bare = (more: Change): Sample =>
    sample(
      noteAdd,
      async (_, { audit }) => {
        await audit();
        return { id: noNote };
      },
      { ...open, ...more },
    );
  for (const [of, record] of [
    [bare({}), account],
    [bare({ target: () => ({ firm: true }) }), null],
    [bare({ target: () => ({ firm: true, records: [] }) }), null],
  ] as const) {
    const call = adding('of the firm itself');
    assert.equal((await of.dispatch(call)).answer, 'ok');
    assert.deepEqual(await of.dispatch(call), { answer: 'ok', replayed: true, made: {} });
    assert.deepEqual(
      [of.ran(), told(of), of.details()],
      [
        1,
        [
          ['done', null, null],
          ['done', null, record],
        ],
        [null, again],
      ],
    );
  }
});

test('dispatch: a record that is only of a practice is not named beside the firm, and the log says so [FR-P3-003, FR-P3-040, LD-220]', async () => {
  const about = (type: string): Change => ({
    target: () => ({ firm: true, records: [{ type, id: note1 }] }),
  });
  // The event is not written without the record instead: such a target is a mistake of ours,
  // and it is told.
  for (const type of ['part', 'removal', 'classification', 'upload']) {
    const wrong = read(about(type));
    assert.deepEqual(await wrong.dispatch(reading()), { answer: 'not_found' });
    assert.deepEqual(wrong.events(), [], type);
    const [line, ...more] = wrong.said();
    assert.deepEqual(
      [line?.level, line?.code, line?.error, more.length],
      ['error', 'operation.unrecorded', 'DatabaseError', 1],
      type,
    );
  }
});

test('dispatch: a read answers only when its event is committed [FR-P3-041]', async () => {
  let inside: string[] | undefined;
  const of: Sample = sample(noteRead, async (input: ReadInput, context) => {
    const row = await readNote(input, context);
    await context.audit();
    // Written, and not yet there for anybody else.
    inside = outcomes(of);
    return row;
  });
  assert.deepEqual(await of.dispatch(reading()), firstNote);
  assert.deepEqual([inside, outcomes(of)], [[], ['done']]);

  // The event is written and cannot be kept: nothing of what was read is answered.
  const unkept = sample(noteRead, async (input: ReadInput, context) => {
    const row = await readNote(input, context);
    await context.audit();
    await context.query(
      `INSERT INTO sample.note (id, firm_id, practice_id, body, after_id)
       VALUES (pg_catalog.uuidv7(), $1, $2, 'spoils the commit', $3)`,
      [context.principal.firmId, input.practice_id, noNote],
    );
    return row;
  });
  assert.deepEqual(await unkept.dispatch(reading()), { answer: 'conflict' });
  assert.deepEqual([unkept.ran(), outcomes(unkept)], [1, ['failed']]);
});

/** Holds one note in a transaction of another caller, until `free`, or while it takes a second. */
async function holding(
  first: string,
): Promise<{ take: (second: string) => void; free: () => void; over: Promise<unknown> }> {
  // Two locks in the wrong order are what the helper refuses: this database does not ask it.
  rivals ??= database(2, { checkLockOrder: false });
  let next: (second: string | null) => void = () => undefined;
  let isHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (isHeld = resolve));
  const over = rivals.inScope(tokenOf('manager'), async (tx) => {
    const said = new Promise<string | null>((resolve) => (next = resolve));
    await tx.takeLocks([{ table: 'sample.note', ids: [first] }]);
    isHeld();
    const second = await said;
    if (second !== null) await tx.takeLocks([{ table: 'sample.note', ids: [second] }]);
  });
  await Promise.race([held, over]);
  return {
    take: (second) => {
      next(second);
    },
    free: () => {
      next(null);
    },
    over,
  };
}
let rivals: Database | undefined;

/**
 * A real deadlock, met by the transaction of this context: it holds the first note and asks
 * for the second, while a rival holds the second and asks for the first. The rival has
 * looked for a deadlock and found none before the ring is closed, so the server ends the
 * one that closes it, which is this.
 */
async function meetDeadlock(
  { takeLocks }: HandlerContext,
  over: Promise<unknown>[],
): Promise<void> {
  const rival = await holding(note2);
  over.push(rival.over);
  await takeLocks([{ table: 'sample.note', ids: [note1] }]);
  rival.take(note1);
  const waiting = 'SELECT count(*) FROM pg_catalog.pg_locks WHERE NOT granted';
  while (server.sql(name, waiting) === '0') await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await takeLocks([{ table: 'sample.note', ids: [note2] }]);
}

test(
  'dispatch: a read that met a deadlock is run once more, a change never [ADR-055]',
  { timeout: 60_000 },
  async () => {
    const loose = database(2, { checkLockOrder: false });
    const over: Promise<unknown>[] = [];
    const deadlock = { level: 'error', code: 'operation.deadlock', error: 'DatabaseError' };
    /** Meets a deadlock in its first runs, as many as are named, and then does its work. */
    const meeting = (times: number) => {
      let runs = 0;
      return async (context: HandlerContext): Promise<void> => {
        runs += 1;
        if (runs <= times) await meetDeadlock(context, over);
      };
    };
    const readAfter = (times: number, base: typeof noteRead | typeof noteList): Sample => {
      const met = meeting(times);
      return sample(
        base,
        async (input: ReadInput, context) => {
          await met(context);
          const row = await readNote(input, context);
          if ('action' in base.audit) await context.audit();
          return row;
        },
        { input: noteRead.input, output: noteRead.output },
        loose,
      );
    };

    const op = 'sample.note_read';
    const once = readAfter(1, noteRead);
    assert.deepEqual(await once.dispatch(reading()), firstNote);
    assert.deepEqual([once.ran(), outcomes(once)], [2, ['failed', 'done']]);
    assert.deepEqual(once.said(), [{ ...deadlock, op }]);
    // Without an event, the same.
    const plain = readAfter(1, noteList);
    const { input } = reading();
    assert.deepEqual(await plain.dispatch(listing({ input })), firstNote);
    assert.deepEqual([plain.ran(), plain.counts], [2, { act: 0, inScope: 2 }]);

    // A third run would find the way free.
    const twice = readAfter(2, noteRead);
    assert.deepEqual(await twice.dispatch(reading()), { answer: 'busy' });
    assert.deepEqual([twice.ran(), outcomes(twice)], [2, ['failed', 'failed']]);
    assert.deepEqual(twice.said(), [
      { ...deadlock, op },
      { ...deadlock, op, answer: 'busy' },
    ]);

    const metByChange = meeting(1);
    const changes = sample(
      noteAdd,
      async (added: AddInput, context) => {
        const row = await addNote(added, context);
        await metByChange(context);
        await context.audit();
        return row;
      },
      {},
      loose,
    );
    assert.deepEqual(await changes.dispatch(adding('met a deadlock')), { answer: 'busy' });
    assert.deepEqual([changes.ran(), outcomes(changes)], [1, ['failed']]);
    assert.equal(notes('met a deadlock'), 0);
    assert.deepEqual(changes.said(), [{ ...deadlock, op: 'sample.note_add', answer: 'busy' }]);
    await Promise.all(over);
    assert.equal(over.length, 5);

    // A job of the system is no read either. No other error is a reason to run again.
    const system = sample(noteAdd, () => Promise.reject(new DatabaseError('deadlock')), {
      kind: 'system',
    });
    assert.deepEqual(await system.dispatch(adding('by the system')), { answer: 'busy' });
    assert.equal(system.ran(), 1);
    for (const kind of ['serialization', 'lock_timeout', 'timeout', 'busy', 'gone'] as const) {
      const other = sample(noteRead, () => Promise.reject(new DatabaseError(kind)));
      await other.dispatch(reading());
      assert.equal(other.ran(), 1, kind);
    }
  },
);

test('dispatch: a commit that was not answered is failed, and never run again [ADR-055]', async () => {
  const between = await lossy(pooler.url(name, 'rcm_application'));
  const on = database(1, { connectionString: between.url });
  const of = sample(
    noteAdd,
    async (input: AddInput, context) => {
      const row = await addNote(input, context);
      await context.audit();
      between.lose();
      return row;
    },
    {},
    on,
  );
  assert.deepEqual(await of.dispatch(adding('kept, and not known')), { answer: 'failed' });
  // The server kept it, which nobody here could know: the log says that it is not known.
  assert.deepEqual([of.ran(), notes('kept, and not known'), outcomes(of)], [1, 1, ['done']]);
  const unknown = { level: 'error', code: 'operation.unrecorded', error: 'DatabaseError' };
  const [told, ...own] = of.said();
  assert.deepEqual([told?.code, String(told?.op).startsWith('note.case_')], [unknown.code, true]);
  assert.deepEqual(own, [{ ...unknown, op: 'sample.note_add', answer: 'failed' }]);

  // A read is not run again either, also when the error calls itself a deadlock.
  const lost = sample(
    noteRead,
    async (input: ReadInput, context) => {
      const row = await readNote(input, context);
      await context.audit();
      between.lose();
      return row;
    },
    {},
    on,
  );
  assert.deepEqual(await lost.dispatch(reading()), { answer: 'failed' });
  assert.equal(lost.ran(), 1);
  const claimed = sample(noteRead, () =>
    Promise.reject(Object.assign(new DatabaseError('deadlock'), { outcome: 'unknown' })),
  );
  assert.deepEqual(await claimed.dispatch(reading()), { answer: 'failed' });
  assert.equal(claimed.ran(), 1);
  assert.equal(claimed.said()[0]?.code, 'operation.unrecorded');
});

test(
  'dispatch: two calls at once on a pool of one connection both end [ADR-006]',
  { timeout: 20_000 },
  async () => {
    const one = database(1);
    const good = read(undefined, one);
    const bad = read(undefined, one);
    const refused = { input: { practice_id: a2, note_id: noteOfA2 } };
    // A refusal needs a second transaction for its event, when the first was given back.
    assert.deepEqual(
      await Promise.all([
        good.dispatch(reading()),
        bad.dispatch(reading(refused)),
        good.dispatch(reading()),
        bad.dispatch(reading(refused)),
      ]),
      [firstNote, { answer: 'not_found' }, firstNote, { answer: 'not_found' }],
    );
    assert.deepEqual(
      [outcomes(good), outcomes(bad)],
      [
        ['done', 'done'],
        ['refused', 'refused'],
      ],
    );
  },
);

test('dispatch: a context that is kept is over with its transaction [ADR-006]', async () => {
  const one = database(1);
  const kept: HandlerContext[] = [];
  const of = sample(
    noteRead,
    async (input: ReadInput, context) => {
      kept.push(context);
      // An attempt has a context of its own, with the same in it, and is undone alone.
      await context
        .attempt(async (inner) => {
          kept.push(inner);
          await inner.audit();
          await inner.query('SELECT 1 / 0');
        })
        .catch(() => undefined);
      await context.attempt((inner) => inner.audit());
      return readNote(input, context);
    },
    {},
    one,
  );
  assert.deepEqual(await of.dispatch(reading()), firstNote);
  assert.deepEqual(outcomes(of), ['done']);
  // Looked at here: a failed assertion inside the attempt would be taken for its failure.
  assert.equal(kept.length, 2);
  for (const context of kept) {
    assert.ok(Object.isFrozen(context));
    assert.deepEqual(Object.keys(context).sort(), [
      ...['afterCommit', 'attempt', 'audit', 'made', 'principal', 'query', 'session', 'takeLocks'],
    ]);
    assert.equal(context.principal, kept[0]?.principal);
  }
  for (const { query, audit, takeLocks, attempt } of kept) {
    for (const use of [
      () => query('SELECT 1'),
      () => audit(),
      () => takeLocks([{ table: 'sample.note', ids: [note1] }]),
      () => attempt(() => Promise.resolve()),
    ]) {
      await assert.rejects(use, /of this handle is over/);
    }
  }
  assert.deepEqual(await of.dispatch(reading()), firstNote);
  assert.deepEqual(outcomes(of), ['done', 'done']);
});

test('dispatch: a call is read once, and nothing that is changed later is used [ADR-006]', async () => {
  // Changed by the handler in its first run, which fails so that there is a second.
  const call = {
    ...reading({ origin: { sourceAddress: '203.0.113.7', country: 'US' } }),
    input: { practice_id: a1, note_id: note1 },
    origin: { sourceAddress: '203.0.113.7', country: 'US' },
  };
  const change = (): void => {
    Object.assign(call.input, { practice_id: b1, note_id: noteOfB1 });
    Object.assign(call.origin, { sourceAddress: '198.51.100.9', country: 'CA' });
    Object.assign(call, {
      name: 'sample.other',
      caller: 'job',
      token: tokenOf('visitor'),
      key: 'x',
    });
  };
  const seen: ReadInput[] = [];
  const of = sample(noteRead, async (input: ReadInput, context) => {
    seen.push({ ...input });
    // Its own copy of the input, too: the second run has another.
    Object.assign(input, { note_id: noteOfA2 });
    if (seen.length === 1) {
      change();
      throw new DatabaseError('deadlock');
    }
    await context.audit();
    return readNote(seen[1] ?? input, context);
  });
  assert.deepEqual(await of.dispatch(call), firstNote);
  assert.deepEqual(seen, Array(2).fill({ practice_id: a1, note_id: note1 }));
  const said = {
    ...{ session: people.worker.session, address: '203.0.113.7', country: 'US' },
    roles: ['note_keeper'],
  };
  assert.deepEqual(of.events(), [
    // Written after the change was made.
    { ...said, outcome: 'failed', practice: a1, record: note1 },
    { ...said, outcome: 'done', practice: null, record: null },
  ]);

  // The target cannot change what the handler gets, nor by the object it returned.
  let named: { practices: string[] } | undefined;
  const targeted = sample(
    noteRead,
    async (input: ReadInput, context) => {
      named?.practices.splice(0, 1, b1);
      await context.audit();
      return readNote(input, context);
    },
    {
      target: (input: ReadInput) => {
        const { practice_id } = input;
        Object.assign(input, { note_id: noteOfA2 });
        return (named = { practices: [practice_id] });
      },
    },
  );
  assert.deepEqual(await targeted.dispatch(reading()), firstNote);

  // Every field is asked for once, and the input as well.
  const asked: string[] = [];
  const counting = (value: object): object =>
    Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(value).map(([key, held]) => [
          key,
          {
            enumerable: true,
            get: () => {
              asked.push(key);
              return held as unknown;
            },
          },
        ]),
      ),
    );
  const input = counting({ practice_id: a1, body: 'read once' });
  const origin = counting({ sourceAddress: '203.0.113.7', country: 'US' });
  const adds = add();
  const result = await adds.dispatch(counting(adding('', { input, origin })) as Call);
  assert.equal(result.answer, 'ok');
  assert.deepEqual(asked.sort(), [
    ...['body', 'caller', 'country', 'input', 'key', 'name', 'origin', 'practice_id'],
    ...['sourceAddress', 'token'],
  ]);

  // The registry is the one the dispatcher was made with, whatever a caller brings.
  const other = { ...reading({ name: 'sample.note_list' }), registry: registryOf(noteList) };
  assert.deepEqual(await of.dispatch(other), { answer: 'not_found' });
});

test('dispatch: a log that fails changes no answer [ADR-006]', async () => {
  const failing: Logger = { info: trap, warn: trap, error: trap };
  const { dispatch } = dispatcher({
    registry: registryOf(noteRead),
    database: db,
    logger: failing,
  });
  assert.deepEqual(await dispatch(reading({ token: tokenOf('visitor') })), { answer: 'refused' });
  assert.deepEqual(await dispatch(null as unknown as Call), { answer: 'failed' });
});

/** The keys that are kept, and their outcomes with what they made. */
const keyRows = (): { keys: number; outcomes: number } =>
  JSON.parse(
    server.sql(
      name,
      `SELECT json_build_object('keys', (SELECT count(*) FROM platform.request_key),
                                'outcomes', (SELECT count(*) FROM platform.request_key_outcome))`,
    ),
  ) as { keys: number; outcomes: number };
/** The answer to a change that was done, and to one that was done before it. */
const madeNote = (result: Result): Result => {
  assert.ok('output' in result, JSON.stringify(result));
  const { id } = result.output as { id: string };
  return { answer: 'ok', replayed: true, made: { note: id, version: 1 } };
};
const again = { replay: true };
/** Takes the role or the practice of the mover away, and gives it back. */
const moving =
  (set: string) =>
  (table: 'role_grant' | 'practice_assignment'): void => {
    server.sql(
      name,
      `UPDATE identity.${table} SET ${set} WHERE account_id = '${people.mover.account}'`,
    );
  };
const taken = moving(`state = 'ended', ended_at = clock_timestamp()`);
const given = moving(`state = 'in_force', ended_at = NULL`);
/** Adds a note, and its event and what it made, when `before` has ended. */
const addAfter =
  (before: (input: AddInput, context: HandlerContext) => unknown) =>
  async (input: AddInput, context: HandlerContext): Promise<{ id: string }> => {
    const row = await addNote(input, context);
    await context.audit({ practice: input.practice_id });
    context.made({ note: row.id, version: 1 });
    await before(input, context);
    return row;
  };

test('dispatch: a change with the key of an earlier one is not done again [ADR-040]', async () => {
  const of = add();
  const before = keyRows();
  const call = adding('sent twice');
  const first = await of.dispatch(call);
  const replay = madeNote(first);
  // Again and again: what was made, and nothing of the first output.
  assert.deepEqual(await of.dispatch(call), replay);
  assert.deepEqual(of.said(), []);
  assert.deepEqual(await of.dispatch(call), replay);
  assert.deepEqual([of.ran(), notes('sent twice'), of.counts.act], [1, 1, 3]);
  assert.deepEqual(outcomes(of), ['done', 'done', 'done']);
  assert.deepEqual(of.details(), [null, again, again]);
  // The event of a replay says what the call was about.
  const { session } = people.worker;
  assert.deepEqual(
    of.events().map((event) => [event.session, event.practice, event.roles]),
    Array(3).fill([session, a1, ['note_keeper']]),
  );
  assert.deepEqual(keyRows(), { keys: before.keys + 1, outcomes: before.outcomes + 1 });
  assert.equal(
    server.sql(
      name,
      'SELECT outcome FROM platform.request_key_outcome ORDER BY settled_at DESC LIMIT 1',
    ),
    'ok',
  );

  // The key with one value changed, and with another operation: neither is done nor told.
  const { input } = call;
  const copies = add({ name: 'sample.note_copy' });
  for (const [other, sent] of [
    [of, { ...call, input: { ...(input as AddInput), body: 'sent twice, and changed' } }],
    [copies, { ...call, name: 'sample.note_copy' }],
  ] as const) {
    const ran = other.ran();
    assert.deepEqual(await other.dispatch(sent), { answer: 'key_reused' });
    assert.deepEqual(other.said(), [
      { level: 'warn', code: 'operation.refused', op: sent.name, answer: 'key_reused' },
    ]);
    assert.equal(other.ran(), ran);
    assert.equal(outcomes(other).at(-1), 'refused');
  }
  assert.deepEqual([notes('sent twice'), notes('sent twice, and changed')], [1, 0]);

  // The key of another account is another key, for the very same call.
  const each = sample(noteAdd, async (added: AddInput, context) => {
    const body = `${added.body} by ${context.principal.accountId}`;
    const row = await addNote({ ...added, body }, context);
    await context.audit();
    return row;
  });
  const shared = adding('of two accounts');
  for (const who of ['worker', 'manager'] as const) {
    const result = await each.dispatch({ ...shared, token: tokenOf(who) });
    assert.ok('output' in result);
    assert.equal(notes(`of two accounts by ${people[who].account}`), 1);
  }
  assert.equal(each.ran(), 2);
  // One that declares nothing made nothing that it could name.
  assert.deepEqual(await each.dispatch(shared), { answer: 'ok', replayed: true, made: {} });

  // A key that a handler claimed by hand and left without its outcome is not kept.
  const kept = keyRows();
  const claimByHand = ({ principal, query }: HandlerContext): Promise<unknown> =>
    query(
      `INSERT INTO platform.request_key (firm_id, account_id, key_hash, operation, input_hash)
       VALUES ($1, $2, $3, 'sample.note_add', $3)`,
      [principal.firmId, principal.accountId, Buffer.alloc(32, 7)],
    );
  const byHand = sample(
    noteAdd,
    addAfter((_, context) => claimByHand(context)),
  );
  assert.deepEqual(await byHand.dispatch(adding('beside a loose key')), { answer: 'failed' });
  assert.deepEqual([byHand.ran(), notes('beside a loose key')], [1, 0]);
  assert.deepEqual([outcomes(byHand), keyRows()], [['failed'], kept]);
  // Not by a read either, with an event or without one.
  const viewed = sample(noteRead, async (_, context) => {
    await claimByHand(context);
    await context.audit();
    return { id: note1, body: 'the first note' };
  });
  assert.deepEqual(await viewed.dispatch(reading()), { answer: 'failed' });
  assert.deepEqual([viewed.ran(), outcomes(viewed)], [1, ['failed']]);
  const listed = sample(noteList, async (_, context) => {
    await claimByHand(context);
    return { ids: [] };
  });
  assert.deepEqual(await listed.dispatch(listing()), { answer: 'failed' });
  assert.deepEqual([listed.ran(), keyRows()], [1, kept]);
  // One that is there all the same, from an earlier time, stops no other change.
  const { account, firm } = people.manager;
  server.sql(
    name,
    `INSERT INTO platform.request_key (firm_id, account_id, key_hash, operation, input_hash)
     VALUES ('${firm}', '${account}', sha256('loose'), 'sample.note_add', sha256('loose'))`,
  );
  const later = adding('after a loose key', { token: tokenOf('manager') });
  assert.equal((await of.dispatch(later)).answer, 'ok');

  // Nor is an outcome that this path never wrote taken for a good one.
  const odd = adding('of another outcome');
  assert.equal((await of.dispatch(odd)).answer, 'ok');
  server.sql(
    name,
    `UPDATE platform.request_key_outcome SET outcome = 'other'
      WHERE settled_at = (SELECT max(settled_at) FROM platform.request_key_outcome)`,
  );
  assert.deepEqual(await of.dispatch(odd), { answer: 'failed' });
  assert.equal(notes('of another outcome'), 1);
});

test(
  'dispatch: a change sent twice at once has one effect [ADR-040]',
  { timeout: 60_000 },
  async () => {
    /** A change whose first run is held, when it has done its work, until `free` ends it. */
    const held = (): { of: Sample; isDone: Promise<void>; free: (error?: Error) => void } => {
      let isDone: () => void = () => undefined;
      let free: (error?: Error) => void = () => undefined;
      const done = new Promise<void>((resolve) => (isDone = resolve));
      const freed = new Promise<Error | undefined>((resolve) => (free = resolve));
      const work = addAfter(async () => {
        if (of.ran() > 1) return;
        isDone();
        const error = await freed;
        if (error !== undefined) throw error;
      });
      const of: Sample = sample(noteAdd, work);
      return {
        of,
        isDone: done,
        free: (error) => {
          free(error);
        },
      };
    };

    // The first is held for longer than the second waits for it.
    const long = held();
    const call = adding('at once, and held');
    const first = long.of.dispatch(call);
    await Promise.race([long.isDone, first]);
    assert.deepEqual(await long.of.dispatch(call), { answer: 'in_progress' });
    assert.deepEqual(long.of.said().at(-1), {
      level: 'warn',
      code: 'operation.refused',
      op: 'sample.note_add',
      answer: 'in_progress',
    });
    long.free();
    const replay = madeNote(await first);
    assert.deepEqual(await long.of.dispatch(call), replay);
    assert.deepEqual([long.of.ran(), notes('at once, and held')], [1, 1]);
    assert.deepEqual(outcomes(long.of).sort(), ['done', 'done', 'refused']);

    // The first ends while the second waits for it: kept, and undone.
    const waiting = `SELECT count(*) FROM pg_catalog.pg_locks
                      WHERE locktype = 'transactionid' AND NOT granted`;
    const meet = async (body: string, error?: Error): Promise<[Sample, Result, Result]> => {
      const short = held();
      const sent = adding(body);
      const one = short.of.dispatch(sent);
      await Promise.race([short.isDone, one]);
      const other = short.of.dispatch(sent);
      while (server.sql(name, waiting) === '0') {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      short.free(error);
      return [short.of, await one, await other];
    };
    const [kept, done, replayed] = await meet('at once, and kept');
    assert.deepEqual(replayed, madeNote(done));
    assert.deepEqual([kept.ran(), notes('at once, and kept')], [1, 1]);
    assert.deepEqual(kept.details(), [null, again]);

    const [undone, failed, second] = await meet('at once, and undone', new Error('undone'));
    assert.deepEqual(failed, { answer: 'failed' });
    assert.ok('output' in second);
    assert.deepEqual([undone.ran(), notes('at once, and undone')], [2, 1]);
  },
);

test('dispatch: what is left for after the commit runs once it is kept, and never when it is not [ADR-006, FR-P4-030]', async () => {
  const ran: string[] = [];
  const later = (what: string, body: string) => (): Promise<void> => {
    // By another connection: the note is there for everybody.
    ran.push(`${what} ${String(notes(body))}`);
    return Promise.resolve();
  };
  const body = 'what is after it';
  let end: () => void = () => undefined;
  const of = sample(noteAdd, async (input: AddInput, context) => {
    context.afterCommit(later('first', input.body));
    await context.attempt((inner) => {
      inner.afterCommit(later('kept attempt', input.body));
      return Promise.resolve();
    });
    await context
      .attempt((inner) => {
        inner.afterCommit(later('undone attempt', input.body));
        return Promise.reject(new Error('undone'));
      })
      .catch(() => undefined);
    const row = await addNote(input, context);
    await context.audit();
    context.made({ note: row.id, version: 1 });
    end();
    return row;
  });
  const sent = adding(body);
  end = () => {
    assert.deepEqual(ran, []);
  };
  const first = await of.dispatch(sent);
  assert.ok('output' in first);
  assert.deepEqual(ran, ['first 1', 'kept attempt 1']);
  // A replay has nothing left to do.
  assert.deepEqual(await of.dispatch(sent), madeNote(first));
  assert.equal(ran.length, 2);

  // Neither for a refusal, nor for a commit that the database refuses.
  end = () => {
    throw refusedWith('conflict');
  };
  assert.deepEqual(await of.dispatch(adding('refused, with work after it')), {
    answer: 'conflict',
  });
  end = () => undefined;
  server.sql(
    name,
    `CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'invented'; END $$;
     CREATE CONSTRAINT TRIGGER refuse AFTER INSERT ON sample.note DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION public.refuse();`,
  );
  try {
    assert.deepEqual(await of.dispatch(adding('not committed')), { answer: 'failed' });
  } finally {
    server.sql(name, 'DROP TRIGGER refuse ON sample.note; DROP FUNCTION public.refuse();');
  }
  assert.deepEqual([notes('not committed'), ran.length], [0, 2]);

  // One that fails changes no answer and keeps no other from its turn. The log says it.
  const failing = sample(noteAdd, async (input: AddInput, context) => {
    context.afterCommit(() => Promise.reject(new Error(secret('the work after the commit'))));
    context.afterCommit(trap);
    context.afterCommit(later('last', input.body));
    const row = await addNote(input, context);
    await context.audit();
    return row;
  });
  assert.equal((await failing.dispatch(adding('work after it fails'))).answer, 'ok');
  assert.equal(ran.at(-1), 'last 1');
  const line = { level: 'error', code: 'operation.after_commit', op: 'sample.note_add' };
  assert.deepEqual(failing.said(), [
    { ...line, error: 'Error' },
    { ...line, error: 'Error' },
  ]);

  // It ends with its transaction: nothing is taken that would never run.
  let kept: HandlerContext | undefined;
  await sample(noteAdd, (_, context) => {
    kept = context;
    throw refusedWith('conflict');
  }).dispatch(adding('kept'));
  assert.throws(() => kept?.afterCommit(trap), TypeError);
});

test('dispatch: a change that leaves no event is replayed without one [ADR-040, FR-P4-030]', async () => {
  const of = sample(
    noteAdd,
    async (input: AddInput, context) => {
      const row = await addNote(input, context);
      context.made({ note: row.id, version: 1 });
      return row;
    },
    { name: 'file.upload.chunk', audit: { none: 'upload_chunk' } },
  );
  const before = allEvents();
  const sent = adding('sent twice, without an event', { name: 'file.upload.chunk' });
  const first = await of.dispatch(sent);
  assert.deepEqual(await of.dispatch(sent), madeNote(first));
  assert.deepEqual([of.ran(), notes('sent twice, without an event'), allEvents()], [1, 1, before]);
});

test('dispatch: a replay is answered only to a caller who may still do the act [ADR-040]', async () => {
  const of = add();
  const call = adding('by one who is moved', { token: tokenOf('mover') });
  const replay = madeNote(await of.dispatch(call));
  assert.deepEqual(await of.dispatch(call), replay);
  const changed = { ...call, input: { practice_id: a1, body: 'other content' } };

  // Each takes away a part of what `authorize` asks for, and gives it back.
  for (const [table, reason, answer] of [
    ['role_grant', 'permission', 'refused'],
    ['practice_assignment', 'scope', 'not_found'],
  ] as const) {
    taken(table);
    // The key would replay, was used for something else, or is new: the answer is one.
    for (const sent of [call, changed, { ...call, key: randomUUID() }]) {
      assert.deepEqual(await of.dispatch(sent), { answer });
      assert.equal(of.said()[0]?.reason, reason);
      const { outcome, roles } = of.events().at(-1) ?? {};
      // The roles as they are at the event: none once the role was taken.
      const now = table === 'role_grant' ? null : ['note_keeper'];
      assert.deepEqual([outcome, roles], ['refused', now]);
    }
    given(table);
    assert.deepEqual(await of.dispatch(call), replay);
    assert.deepEqual(await of.dispatch(changed), { answer: 'key_reused' });
  }
  assert.deepEqual([of.ran(), notes('by one who is moved')], [1, 1]);
});

test('dispatch: a change that failed can be sent again with its key [ADR-040]', async () => {
  const before = keyRows();
  const failures: [string, (context: HandlerContext) => unknown, Result][] = [
    ['an error', () => Promise.reject(new Error('x')), { answer: 'failed' }],
    ['a refusal', () => Promise.reject(new RefusedWith('conflict')), { answer: 'conflict' }],
    ['a deadlock', () => Promise.reject(new DatabaseError('deadlock')), { answer: 'busy' }],
    [
      'a statement that failed and was hidden',
      ({ query }) => query('SELECT 1 / 0').catch(() => undefined),
      { answer: 'failed' },
    ],
  ];
  for (const [what, fail, result] of failures) {
    const body = `sent again after ${what}`;
    const of: Sample = sample(
      noteAdd,
      addAfter((_, context) => (of.ran() === 1 ? fail(context) : undefined)),
    );
    const call = adding(body);
    assert.deepEqual(await of.dispatch(call), result, what);
    assert.deepEqual([of.ran(), notes(body), keyRows()], [1, 0, before], what);
    const second = await of.dispatch(call);
    assert.ok('output' in second, what);
    assert.deepEqual([of.ran(), notes(body)], [2, 1], what);
    before.keys += 1;
    before.outcomes += 1;
  }

  // An output that does not fit, when the key was settled already.
  let output: unknown = {};
  const misfit = sample(noteAdd, async (input: AddInput, context) => {
    const row = await addNote(input, context);
    await context.audit();
    return output ?? row;
  });
  const call = adding('sent again after a misfit');
  assert.deepEqual(await misfit.dispatch(call), { answer: 'failed' });
  assert.deepEqual(keyRows(), before);
  output = undefined;
  assert.ok('output' in (await misfit.dispatch(call)));
  assert.equal(misfit.ran(), 2);

  // One that `authorize` refused was not claimed.
  const of = add();
  const late = adding('sent again after it was not allowed', { token: tokenOf('mover') });
  taken('role_grant');
  assert.deepEqual(await of.dispatch(late), { answer: 'refused' });
  given('role_grant');
  assert.ok('output' in (await of.dispatch(late)));
  assert.deepEqual([of.ran(), outcomes(of)], [1, ['refused', 'done']]);
});

test('dispatch: a second try after an unanswered commit gets the first result [LD-166]', async () => {
  const between = await lossy(pooler.url(name, 'rcm_application'));
  const on = database(1, { connectionString: between.url });
  for (const [body, end, wasKept] of [
    ['unanswered, and kept', between.lose, true],
    ['unanswered, and not kept', between.cut, false],
  ] as const) {
    let id = '';
    const of: Sample = sample(
      noteAdd,
      async (input: AddInput, context) => {
        const row = await addAfter(() => {
          if (of.ran() === 1) end();
        })(input, context);
        id = row.id;
        return row;
      },
      {},
      on,
    );
    const call = adding(body);
    assert.deepEqual(await of.dispatch(call), { answer: 'failed' }, body);
    assert.equal(of.said().at(-1)?.code, 'operation.unrecorded', body);
    const second = await of.dispatch(call);
    const replay: Result = { answer: 'ok', replayed: true, made: { note: id, version: 1 } };
    assert.deepEqual(second, wasKept ? replay : { answer: 'ok', output: { id } }, body);
    assert.deepEqual([of.ran(), notes(body)], [wasKept ? 1 : 2, 1], body);
    assert.deepEqual(of.details(), wasKept ? [null, again] : [null], body);
    // From here on both are the same.
    assert.deepEqual(await of.dispatch(call), replay, body);
  }
});

test('dispatch: a change that ran out of time is made once when it is sent again [ADR-040, NFR-RES-01]', async () => {
  const short = database(2, { workLimit: 1500 });
  const body = 'out of time';
  const of: Sample = sample(
    noteAdd,
    addAfter((_, { query }) => (of.ran() === 1 ? query('SELECT pg_sleep(3)') : undefined)),
    {},
    short,
  );
  const call = adding(body);
  assert.deepEqual(await of.dispatch(call), { answer: 'busy' });
  assert.deepEqual([of.ran(), notes(body), outcomes(of)], [1, 0, ['failed']]);
  // The statement was still running: the server undoes the act when it has ended.
  const running = `SELECT count(*) FROM pg_catalog.pg_stat_activity
                    WHERE state = 'active' AND query = 'SELECT pg_sleep(3)'`;
  while (server.sql(name, running) !== '0') await new Promise((resolve) => setTimeout(resolve, 50));
  const replay = madeNote(await of.dispatch(call));
  assert.deepEqual(await of.dispatch(call), replay);
  assert.deepEqual([of.ran(), notes(body)], [2, 1]);
  assert.deepEqual(outcomes(of), ['failed', 'done', 'done']);
});

test(
  'dispatch: two changes that met in a deadlock are each made once when sent again [ADR-040, ADR-055]',
  { timeout: 60_000 },
  async () => {
    // Two locks in opposite orders are what the helper refuses: this database does not ask it.
    const loose = database(3, { checkLockOrder: false });
    const bodies = ['one of a deadlock', 'the other of a deadlock'];
    let holding = 0;
    let isMet: () => void = () => undefined;
    const met = new Promise<void>((resolve) => (isMet = resolve));
    const of = sample(
      noteAdd,
      async (input: AddInput, context) => {
        const row = await addNote(input, context);
        context.made({ note: row.id, version: 1 });
        const order = input.body === bodies[0] ? [note1, note2] : [note2, note1];
        for (const id of order) {
          await context.takeLocks([{ table: 'sample.note', ids: [id] }]);
          holding += 1;
          if (holding === 2) isMet();
          await met;
        }
        await context.audit();
        return row;
      },
      {},
      loose,
    );
    const calls = bodies.map((body) => adding(body));
    const first = await Promise.all(calls.map((call) => of.dispatch(call)));
    assert.deepEqual(first.map(({ answer }) => answer).sort(), ['busy', 'ok']);
    assert.deepEqual([of.ran(), outcomes(of).sort()], [2, ['done', 'failed']]);
    // The one that was ended is made now, and the one that was done is told again.
    for (const [index, call] of calls.entries()) {
      const second = await of.dispatch(call);
      const before = first[index];
      assert.ok(before);
      if (before.answer === 'ok') assert.deepEqual(second, madeNote(before));
      else assert.ok('output' in second);
    }
    assert.deepEqual([of.ran(), bodies.map(notes)], [3, [1, 1]]);
  },
);

test('dispatch: a support session gets its own answer to a key, never a replay of a person [ADR-040]', async () => {
  const call = adding('by a person');
  const support = { ...call, caller: 'support' } as const;
  // Of an operation that is for persons it learns that there is none, by any token.
  const persons = add();
  madeNote(await persons.dispatch(call));
  for (const who of ['worker', 'manager', 'nobody']) {
    const answer = await persons.dispatch({ ...support, token: tokenOf(who) });
    assert.deepEqual(answer, { answer: 'not_found' });
  }
  assert.deepEqual([persons.ran(), persons.counts.act], [1, 1]);

  // Of one that is for both it is answered as the account it has, which is not the person's.
  const both = sample(
    noteAdd,
    async (input: AddInput, context) => {
      const body = `${input.body} as ${context.principal.accountId}`;
      const row = await addNote({ ...input, body }, context);
      await context.audit();
      context.made({ note: row.id, version: 1 });
      return row;
    },
    { callers: ['session', 'support'] },
  );
  const shared = adding('by a person, for both');
  const person = madeNote(await both.dispatch(shared));
  const own = madeNote(
    await both.dispatch({ ...shared, caller: 'support', token: tokenOf('manager') }),
  );
  assert.notDeepEqual(own, person);
  assert.deepEqual(
    await both.dispatch({ ...shared, caller: 'support', token: tokenOf('manager') }),
    own,
  );
  // One that may not do the act, and one whose session opens nothing.
  for (const [who, answer] of [
    ['visitor', 'refused'],
    ['nobody', 'signed_out'],
  ] as const) {
    assert.deepEqual(await both.dispatch({ ...shared, caller: 'support', token: tokenOf(who) }), {
      answer,
    });
  }
  assert.deepEqual(await both.dispatch(shared), person);
  assert.equal(both.ran(), 2);
});

test('dispatch: what a change made is declared once, flat, and by a change alone [ADR-040]', async () => {
  const before = keyRows();
  const nested = { note: { id: note1 } } as unknown as Record<string, string>;
  let asks = 0;
  const wrong: [string, (context: HandlerContext) => unknown][] = [
    [
      'twice',
      (context) => {
        context.made({ note: note1 });
        context.made({ note: note1 });
      },
    ],
    [
      'twice, once in an attempt',
      (context) => {
        context.made({ note: note1 });
        return context.attempt((inner) => {
          inner.made({ note: note2 });
          return Promise.resolve();
        });
      },
    ],
    [
      'nested',
      (context) => {
        context.made(nested);
      },
    ],
    [
      'null',
      (context) => {
        context.made(null as unknown as Record<string, string>);
      },
    ],
    [
      'nothing',
      (context) => {
        context.made(undefined as unknown as Record<string, string>);
      },
    ],
    [
      'a value too long',
      (context) => {
        context.made({ note: 'x'.repeat(5000) });
      },
    ],
    [
      'too many values',
      (context) => {
        context.made(
          Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [`n${String(n)}`, n])),
        );
      },
    ],
    [
      'a getter',
      (context) => {
        context.made({
          get note() {
            asks += 1;
            return asks === 1 ? note1 : note2;
          },
        });
      },
    ],
    [
      'nested, and hidden',
      (context) => {
        try {
          context.made(nested);
        } catch {
          // The act fails all the same.
        }
      },
    ],
  ];
  for (const [what, declare] of wrong) {
    const body = `made wrongly: ${what}`;
    const of = sample(noteAdd, async (input: AddInput, context) => {
      const row = await addNote(input, context);
      await context.audit();
      await declare(context);
      return row;
    });
    assert.deepEqual(await of.dispatch(adding(body)), { answer: 'failed' }, what);
    assert.deepEqual([of.ran(), notes(body), outcomes(of)], [1, 0, ['failed']], what);
  }
  assert.deepEqual([keyRows(), asks], [before, 0]);

  // It is kept as it was declared, whatever becomes of the object.
  const values: Record<string, string | number> = { version: 1 };
  const changing = sample(noteAdd, async (input: AddInput, context) => {
    const row = await addNote(input, context);
    await context.audit();
    values.note = row.id;
    context.made(values);
    Object.assign(values, { note: note2, version: 2, more: 'x' });
    return row;
  });
  const changed = adding('made, and changed later');
  assert.deepEqual(madeNote(await changing.dispatch(changed)), await changing.dispatch(changed));

  // What an attempt declared is undone with it, and kept with it.
  const of = sample(noteAdd, async (input: AddInput, context) => {
    await context
      .attempt((inner) => {
        inner.made({ note: noNote });
        return Promise.reject(new Error('undone'));
      })
      .catch(() => undefined);
    return context.attempt((inner) => addAfter(() => undefined)(input, inner));
  });
  const call = adding('made in an attempt');
  assert.deepEqual(madeNote(await of.dispatch(call)), await of.dispatch(call));

  // A read has no key: one that comes is not kept, and it has nothing to declare.
  const reads = read();
  const kept = keyRows();
  const key = randomUUID();
  for (let time = 0; time < 2; time += 1) {
    assert.deepEqual(await reads.dispatch(reading({ key })), firstNote);
  }
  assert.deepEqual([reads.ran(), keyRows(), reads.details()], [2, kept, [null, null]]);
  const declare = (context: HandlerContext): Promise<void> => {
    context.made({ note: note1 });
    return Promise.resolve();
  };
  for (const [base, sent, say] of [
    [noteRead, reading(), declare],
    [noteList, listing(), declare],
    [noteRead, reading(), (context: HandlerContext) => context.attempt(declare)],
  ] as const) {
    let why = '';
    const declaring = sample(base, async (_, context) => {
      if ('action' in base.audit) await context.audit();
      try {
        await say(context);
      } catch (error) {
        why = String(error);
        throw error;
      }
      return { id: note1, body: 'the first note', ids: [] };
    });
    assert.deepEqual(await declaring.dispatch(sent), { answer: 'failed' });
    assert.match(why, /has no key, so it declares nothing/);
  }
  assert.deepEqual(keyRows(), kept);
});

test('dispatch: a refusal is made with an answer of the list alone [SR-P2-050]', async () => {
  const words = ['ok', 'no_such_answer', 'toString', '', undefined, null, ['conflict']];
  for (const word of [...words, { toString: () => 'conflict' }]) {
    assert.throws(() => refusedWith(word), TypeError);
    const of = sample(noteAdd, () => {
      throw refusedWith(word);
    });
    // One word for the caller and for the audit trail.
    assert.deepEqual(await of.dispatch(adding('refused with no answer')), { answer: 'failed' });
    assert.deepEqual([of.ran(), outcomes(of)], [1, ['failed']]);
  }

  // Nor is the answer changed later: whoever tries is stopped, and the refusal stays one.
  for (const change of [
    (made: RefusedWith) => Object.assign(made, { answer: 'ok' }),
    (made: RefusedWith) => Object.defineProperty(made, 'answer', { value: 'ok' }),
    (made: RefusedWith) => delete (made as { answer?: unknown }).answer,
  ]) {
    const kept = new RefusedWith('conflict');
    assert.throws(() => change(kept), TypeError);
    assert.deepEqual([kept.answer, Object.keys(kept).includes('answer')], ['conflict', true]);
    const of = sample(noteAdd, () => {
      try {
        change(kept);
      } catch {
        // Tried, and not done.
      }
      throw kept;
    });
    assert.deepEqual(await of.dispatch(adding('refused and changed')), { answer: 'conflict' });
    assert.deepEqual([of.ran(), outcomes(of)], [1, ['refused']]);
  }
});

test('dispatch: the reason that a handler gives with its refusal is of the list, and only the log tells it [SR-P2-050, FR-P2-085, NFR-SEC-09]', async () => {
  const withReason = (reason: unknown): RefusedWith =>
    new RefusedWith('refused', reason as 'own_rights');
  // Those of `authorize` are its own: a handler that said one would say what it did not check.
  const words = ['permission', 'no_such_reason', 'toString', '', null, ['own_rights'], 1];
  for (const word of [...words, { toString: () => 'own_rights' }]) {
    assert.throws(() => withReason(word), TypeError);
  }

  for (const word of ['own_rights', 'second_person', 'last_administrators', 'limit']) {
    assert.equal(withReason(word).why, word);
  }
  const of = sample(noteAdd, () => {
    throw withReason('own_rights');
  });
  const sent = adding('refused with a reason');
  assert.deepEqual(await of.dispatch(sent), { answer: 'refused' });
  const line = { level: 'warn', code: 'operation.refused', op: sent.name, answer: 'refused' };
  assert.deepEqual(of.said(), [{ ...line, reason: 'own_rights' }]);
  assert.deepEqual([of.ran(), outcomes(of)], [1, ['refused']]);
  assert.equal(
    server.sql(name, `SELECT count(*) FROM audit.event e WHERE e::text LIKE '%own_rights%'`),
    '0',
  );

  // Without one the log tells none, whatever is put beside the refusal, and one that was given stays.
  for (const [made, reason] of [
    [new RefusedWith('refused'), undefined],
    [withReason('own_rights'), 'own_rights'],
  ] as const) {
    const changed = sample(noteAdd, () => {
      Object.assign(made, { reason: 'put_beside' });
      assert.throws(() => Object.assign(made, { why: 'put_beside' }), TypeError);
      throw made;
    });
    assert.deepEqual(await changed.dispatch(adding('refused, and more beside')), {
      answer: 'refused',
    });
    assert.deepEqual(changed.said(), [{ ...line, ...(reason && { reason }) }]);
  }
});

test('dispatch: why a notice was refused by the database is told to the log by its name, and no other name is [FR-P5-005, NFR-SEC-09, LD-224]', async () => {
  const line = { level: 'error', code: 'operation.failed', answer: 'failed' };
  for (const [constraint, reason] of [
    ['notice_not_ready', 'notice_not_ready'],
    ['notice_user', 'notice_user'],
    ['notification_source_key', undefined],
    [null, undefined],
  ] as const) {
    const error = new DatabaseError('defect', '55000', constraint);
    const of = sample(noteAdd, () => Promise.reject(error));
    const sent = adding(`refused by ${String(constraint)}`);
    assert.deepEqual(await of.dispatch(sent), { answer: 'failed' });
    assert.deepEqual(of.said(), [
      { ...line, op: sent.name, ...(reason && { reason }), error: 'DatabaseError' },
    ]);
  }
});

// The last test: it reads what every one above wrote.
test('dispatch: the log names the operation and the answer, and nothing of the call [NFR-SEC-09]', () => {
  assert.ok(lines.length > 60, String(lines.length));
  const codes = new Set<unknown>();
  for (const line of lines) {
    const whole = JSON.parse(line) as Record<string, unknown>;
    codes.add(whole.code);
    const known = ['time', 'level', 'service', 'build', 'code', 'op', 'answer', 'reason', 'error'];
    assert.deepEqual(
      Object.keys(whole).filter((key) => !known.includes(key)),
      [],
      line,
    );
    if ('op' in whole) {
      assert.match(String(whole.op), /^(?:sample\.note_(?:read|add|list|copy)|note\.[a-z0-9_]+)$/);
    }
  }
  assert.deepEqual([...codes].sort(), [
    'operation.after_commit',
    'operation.deadlock',
    'operation.failed',
    'operation.refused',
    'operation.unrecorded',
  ]);
  // A text of one or two characters is in any line by chance; the names are the entries' own.
  const names = ['read', 'add', 'list', 'copy'].map((of) => `sample.note_${of}`);
  const looked = [...brought].filter((text) => text.length > 2 && !names.includes(text));
  for (const text of [
    tokenOf('worker'),
    a1,
    note1,
    'a good change',
    'the handler of the order failed',
  ]) {
    assert.ok(looked.includes(text), text);
  }
  const all = lines.join('');
  assert.deepEqual(
    looked.filter((text) => all.includes(text)),
    [],
  );
});
