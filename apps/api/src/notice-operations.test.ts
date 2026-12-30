import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows, type Operation } from '@rcm/catalogue';
import { startServer, type Pooler } from '@rcm/test-db';
import {
  bringRows,
  productPooler,
  releasedDatabase,
  type Person,
  type Released,
} from '@rcm/test-product';
import { actions, actionsWith } from './actions.ts';
import { operations, operationsWith } from './operations.ts';
import { runServer } from './test-support/run-server.ts';

const registry = catalogue(operations, actions);
assert.ok(registry.ok);
const all: Operation[] = Object.values(registry.operations);

const server = startServer();
let released: Released;
let pooler: Pooler;
before(async () => {
  released = await releasedDatabase(server);
  await bringRows(server, released.database, rows(registry));
  // Requests at once wait for each other here, however long a slow machine takes to a commit: the
  // login ends a wait for a lock after 300 ms. Before the pooler connects.
  sql(`ALTER ROLE rcm_application IN DATABASE ${released.database} SET lock_timeout = '10s'`);
  pooler = await productPooler(server);
});
after(() => {
  server.stop();
});
const sql = (text: string): string => server.sql(released.database, text);

const list = 'notice.list_own';
const counter = 'notice.count_own';
const open = 'notice.open_own';

interface Answered {
  status: number;
  said: { answer: string; output?: unknown; replayed?: boolean };
}
interface Shown {
  id: string;
  kind: string;
  title: string;
  line: string;
  raised_at: string;
  opened_at: string | null;
}
type Ask = (operation: string, by: Person, input?: unknown, key?: string) => Promise<Answered>;

async function running(t: TestContext) {
  const { address, output } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(released.database, 'rcm_application'),
    TEST_OPERATIONS: 'product',
  });
  const ask: Ask = async (operation, { token }, input = {}, key = randomUUID()) => {
    const response = await fetch(`${address}/api/op/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sample-token': token,
        'idempotency-key': key,
      },
      body: JSON.stringify(input),
    });
    return { status: response.status, said: (await response.json()) as Answered['said'] };
  };
  const outputOf = async (operation: string, by: Person, input?: unknown): Promise<unknown> => {
    const { status, said } = await ask(operation, by, input);
    assert.equal(status, 200, `${operation}: ${JSON.stringify(said)}`);
    return said.output;
  };
  return {
    ask,
    output,
    listed: async (by: Person, input?: unknown): Promise<Shown[]> =>
      ((await outputOf(list, by, input)) as { notices: Shown[] }).notices,
    unopened: async (by: Person): Promise<number> =>
      ((await outputOf(counter, by)) as { unopened: number }).unopened,
    done: outputOf,
  };
}

/** Tells a reader of something directly, as the database keeps it: no wired act names a practice. */
function tell(firm: string, to: Person, { practice = '', kind = 'NT-09', ago = '0' } = {}): string {
  const said = sql(
    `WITH n AS (
       INSERT INTO notice.notification
         (firm_id, practice_id, kind_code, subject_type, subject_id, event_count, event_date, source_key, raised_at)
       VALUES ('${firm}', nullif('${practice}', '')::uuid, '${kind}', 'account', '${to.account}', 1, '2027-03-09',
               '${randomUUID()}', clock_timestamp() - interval '${ago}')
       RETURNING id, firm_id, raised_at)
     INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no, queued_at)
     SELECT firm_id, id, '${to.account}', 1, raised_at FROM n RETURNING id`,
  );
  return said.split('\n')[0] ?? '';
}
const events = (): string => sql('SELECT count(*) FROM audit.event');

test('notice operations: the three are declared, with files and without, and each as its rule says [FR-P5-002, FR-P5-027, ADR-006, LD-230]', () => {
  const small = catalogue(operationsWith(null), actionsWith(false));
  assert.ok(small.ok);
  for (const held of [registry, small]) {
    const shared = {
      ...{ permission: { none: 'own_notices' }, callers: ['session'] },
      runsIn: ['setup', 'active', 'suspended_contract', 'suspended_security', 'leaving'],
    };
    const polled = {
      ...{ ...shared, kind: 'read', idempotency: 'none' },
      ...{ audit: { none: 'own_notices_read' }, activity: false },
    };
    assert.deepEqual(
      [list, counter, open].map((name) => {
        const { kind, permission, audit, activity, runsIn, callers, idempotency } =
          held.find(name) ?? {};
        return { kind, permission, audit, activity, runsIn, callers, idempotency };
      }),
      [
        polled,
        polled,
        {
          ...{ ...shared, kind: 'change', idempotency: 'client_key' },
          ...{ audit: { none: 'own_notice_opened' }, activity: true },
        },
      ],
    );
  }
});

/**
 * The operations whose call is no input of a person, each with why. A session in which nothing
 * else is called ends at its idle limit: a new one here keeps nobody signed in, and one that a
 * page sends by itself and that is not here keeps everybody.
 */
const noActivity: Readonly<Record<string, string>> = {
  'notice.count_own': 'the page asks again every few seconds (FR-P5-027)',
  'notice.list_own': 'the page asks again every few seconds (FR-P5-027)',
  'session.end_own': 'a session that ends is used no more, and another is not used by it',
  'session.sign_out': 'the session ends with it',
};

test('operations: which are no activity of the session, and that every other is one [FR-P5-027, FR-P1-021, LD-230]', () => {
  assert.deepEqual(
    all
      .filter(({ activity }) => !activity)
      .map(({ name }) => name)
      .sort(),
    Object.keys(noActivity),
    'say why the call of the operation is no input of a person, or let it count',
  );
});

test('notice.list_own: after a real act the user and the other administrators read it in words, and who did it does not [FR-P5-002, FR-P5-003, FR-P2-081, LD-230]', async (t) => {
  const { ask, listed, unopened } = await running(t);
  const { id: firm, practices } = released.firm('active');
  const [by, second, third] = [1, 2, 3].map(() =>
    released.person(firm, ['firm_administrator'], []),
  );
  const user = released.person(firm, ['coder'], []);
  const bystander = released.person(firm, ['manager'], 'every');
  assert.ok(by && second && third);
  const day = (): string => sql(`SELECT (now() AT TIME ZONE 'America/New_York')::date`);
  const days = [day()];
  const given = await ask('practice.assign', by, {
    ...{ user_account: user.account, practice: practices[0] },
  });
  assert.equal(given.status, 200);
  days.push(day());
  const before = events();
  for (const reader of [user, second, third]) {
    const [notice, ...more] = await listed(reader);
    assert.ok(notice !== undefined && more.length === 0);
    const { id, raised_at: raised, ...rest } = notice;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.ok(Math.abs(Date.now() - Date.parse(raised)) < 60_000);
    const said = (date: string) => ({
      ...{ kind: 'NT-09', title: 'Access changed', opened_at: null },
      line: `A role or a practice assignment in your firm changed on ${date}.`,
    });
    assert.deepEqual(rest, said(days.find((one) => rest.line.includes(one)) ?? ''));
    assert.equal(await unopened(reader), 1);
  }
  for (const other of [by, bystander]) {
    assert.deepEqual(await listed(other), []);
    assert.equal(await unopened(other), 0);
  }
  // Neither the list nor the counter leaves an event, as the reading of one's own sessions.
  assert.equal(events(), before);
});

test('notice.list_own: 60 notices come by pages of 20, newest first, though one arrives between two [FR-P5-002, LD-230]', async (t) => {
  const { listed, unopened } = await running(t);
  const { id: firm } = released.firm();
  const reader = released.person(firm, [], []);
  const told = Array.from({ length: 60 }, (_, at) =>
    tell(firm, reader, { ago: `${String(at + 1)} minutes` }),
  );
  tell(firm, reader, { ago: '90 days 1 minute' });
  assert.equal(await unopened(reader), 60);
  const seen = (await listed(reader)).map(({ id }) => id);
  assert.equal(seen.length, 20);
  for (const size of [20, 20, 0]) {
    tell(firm, reader);
    const page = await listed(reader, { before: seen.at(-1), page: 20 });
    assert.equal(page.length, size);
    seen.push(...page.map(({ id }) => id));
  }
  assert.deepEqual(seen, told);
  // An identifier in capitals is the same one.
  const [next] = await listed(reader, { before: seen[0]?.toUpperCase(), page: 1 });
  assert.equal(next?.id, seen[1]);
});

test('notice.list_own: a page that is none and a notice to go on from that is not the reader’s are invalid, whosever it is [SR-P5-08, FR-P2-001, LD-230]', async (t) => {
  const { ask, output } = await running(t);
  const [{ id: firm }, { id: firmB }] = [released.firm(), released.firm()];
  const [reader, other] = [released.person(firm, [], []), released.person(firm, [], [])];
  const abroad = released.person(firmB, [], []);
  tell(firm, reader);
  for (const input of [
    ...[0, 51, 1.5, 'twenty', null].map((page) => ({ page })),
    ...['no identifier', null].map((one) => ({ before: one })),
    { account: other.account },
  ]) {
    const { status, said } = await ask(list, reader, input);
    assert.deepEqual([status, said.answer], [400, 'invalid_input'], JSON.stringify(input));
  }
  const ids = [tell(firm, other), tell(firmB, abroad), randomUUID()];
  const answers = [];
  for (const before of ids) answers.push(await ask(list, reader, { before }));
  assert.deepEqual(answers, Array(3).fill(answers[0]));
  assert.deepEqual(
    [answers[0]?.status, answers[0]?.said.answer],
    [400, 'invalid_input'],
    JSON.stringify(answers[0]),
  );
  // It is the caller's mistake and no failure of ours, and the log names no notice.
  assert.equal(output().includes('operation.failed'), false, output());
  for (const id of ids) assert.equal(output().includes(id), false);
  assert.equal((await ask(counter, reader, { account: other.account })).status, 400);
});

test('notice.open_own: it is opened once, the counter falls by one, and no event is written [FR-P5-002, ST-P5-13, LD-230]', async (t) => {
  const { ask, listed, unopened, done } = await running(t);
  const { id: firm } = released.firm();
  const reader = released.person(firm, [], []);
  const [old, young] = [tell(firm, reader, { ago: '1 hour' }), tell(firm, reader)];
  assert.equal(await unopened(reader), 2);
  const before = events();
  const key = randomUUID();
  assert.deepEqual(await ask(open, reader, { delivery: old }, key), {
    status: 200,
    said: { answer: 'ok', output: { delivery: old } },
  });
  const row = (): string =>
    sql(
      `SELECT concat_ws('|', state, version, opened_at) FROM notice.delivery WHERE id = '${old}'`,
    );
  const once = row();
  assert.match(once, /^opened\|2\|/);
  assert.equal(await unopened(reader), 1);
  // Sent again with its key, and asked again with another.
  const again = await ask(open, reader, { delivery: old }, key);
  assert.deepEqual([again.status, again.said.replayed], [200, true]);
  assert.deepEqual(await done(open, reader, { delivery: old.toUpperCase() }), { delivery: old });
  assert.deepEqual([row(), await unopened(reader)], [once, 1]);
  assert.deepEqual(
    (await listed(reader)).map(({ id, opened_at: at }) => [id, at !== null]),
    [
      [young, false],
      [old, true],
    ],
  );
  assert.equal(events(), before);
  // Two tabs at once.
  const both = await Promise.all([1, 2].map(() => done(open, reader, { delivery: young })));
  assert.deepEqual(both, [{ delivery: young }, { delivery: young }]);
  assert.equal(await unopened(reader), 0);
});

test('notice.open_own: one of another person, of another firm and of nobody are not found, and nothing is written [SR-P5-08, FR-P2-001, LD-230]', async (t) => {
  const { ask } = await running(t);
  const [{ id: firm }, { id: firmB }] = [released.firm(), released.firm()];
  const [reader, other] = [released.person(firm, [], []), released.person(firm, [], [])];
  const ids = [tell(firm, other), tell(firmB, released.person(firmB, [], [])), randomUUID()];
  for (const delivery of ids) {
    assert.deepEqual(await ask(open, reader, { delivery }), {
      status: 404,
      said: { answer: 'not_found', words: 'This was not found.' },
    });
  }
  assert.equal(
    sql(
      `SELECT count(*) FROM notice.delivery WHERE firm_id IN ('${firm}', '${firmB}') AND state = 'listed' AND version = 1`,
    ),
    '2',
  );
});

test('notice.list_own: a notice of a practice is there while its reader is assigned to the practice [SR-P5-08, FR-P5-003, LD-230]', async (t) => {
  const { ask, listed, unopened } = await running(t);
  const { id: firm, practices } = released.firm('active', 'active');
  const [practice = '', another = ''] = practices;
  const by = released.person(firm, ['firm_administrator'], []);
  const reader = released.person(firm, ['coder'], [practice]);
  const [its, theirs] = [
    tell(firm, reader, { practice }),
    tell(firm, reader, { practice: another }),
  ];
  const shows = async (): Promise<boolean> => {
    const rows = await listed(reader);
    assert.equal(rows.length, await unopened(reader));
    assert.equal(
      rows.some(({ id }) => id === theirs),
      false,
    );
    return rows.some(({ id }) => id === its);
  };
  const change = async (operation: string): Promise<void> => {
    const input = { user_account: reader.account, practice };
    assert.equal((await ask(operation, by, input)).status, 200);
  };
  assert.equal(await shows(), true);
  await change('practice.unassign');
  assert.equal(await shows(), false);
  await change('practice.assign');
  assert.equal(await shows(), true);
});

test('notice.list_own: a notice whose kind has no words here is shown with the neutral line, and counted [LD-230]', async (t) => {
  const { listed, unopened } = await running(t);
  const { id: firm } = released.firm();
  const reader = released.person(firm, [], []);
  // One that has no wording in this build, and one that this build does not know.
  tell(firm, reader, { kind: 'NT-10', ago: '1 minute' });
  tell(firm, reader, { kind: 'NT-999' });
  const rows = await listed(reader);
  assert.deepEqual(
    rows.map(({ kind, title, line }) => ({ kind, title, line })),
    ['NT-999', 'NT-10'].map((kind) => ({
      ...{ kind, title: 'A notice', line: 'The words of this notice are not available.' },
    })),
  );
  assert.equal(await unopened(reader), 2);
});
