import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows } from '@rcm/catalogue';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productPooler, releasedDatabase, type Released } from '@rcm/test-product';
import { actions, actionsWith } from './actions.ts';
import { operations, operationsWith } from './operations.ts';
import { runServer } from './test-support/run-server.ts';

const server = startServer();
let released: Released;
let pooler: Pooler;
after(() => {
  server.stop();
});

/** A person of the released roles, with a session. */
interface Someone {
  account: string;
  token: string;
}
let firm: string;
let [p1, p2]: string[] = [];
let other: { firm: string; practice: string; user: Someone };
/** Holds no role: what they see is what is given to them here. */
const user = (practices: readonly string[] = []): Someone => released.person(firm, [], practices);

before(async () => {
  released = await releasedDatabase(server);
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  await bringRows(server, released.database, rows(registry));
  // Requests at once wait for each other here, however long a slow machine takes to a commit: the
  // login ends a wait for a lock after 300 ms. Before the pooler connects.
  sql(`ALTER ROLE rcm_application IN DATABASE ${released.database} SET lock_timeout = '10s'`);
  pooler = await productPooler(server);
  const own = released.firm('active', 'active');
  firm = own.id;
  [p1, p2] = own.practices;
  const { id, practices } = released.firm('active');
  other = {
    firm: id,
    practice: practices[0] ?? '',
    user: released.person(id, ['firm_administrator'], []),
  };
});

interface Answered {
  status: number;
  said: Record<string, unknown>;
}
type Ask = (operation: string, by: Someone, input: unknown, key?: string) => Promise<Answered>;

/** The server of the product as a process, how it is asked, and what it wrote to its log. */
async function running(t: TestContext): Promise<{ ask: Ask; output: () => string }> {
  const { address, output } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(released.database, 'rcm_application'),
    TEST_OPERATIONS: 'product',
  });
  const ask: Ask = async (operation, { token }, input, key = randomUUID()) => {
    const response = await fetch(`${address}/api/op/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sample-token': token,
        'idempotency-key': key,
      },
      body: JSON.stringify(input),
    });
    return { status: response.status, said: (await response.json()) as Record<string, unknown> };
  };
  return { ask, output };
}

const [give, take] = ['practice.assign', 'practice.unassign'];
const notFound: Answered = {
  status: 404,
  said: { answer: 'not_found', words: 'This was not found.' },
};
const refused: Answered = {
  status: 403,
  said: { answer: 'refused', words: 'You cannot do this.' },
};
const sql = (text: string): string => server.sql(released.database, text);

/** The row that a call answered with, and whether it wrote it. */
function wrote({ status, said }: Answered): { assignment: string; changed: boolean } {
  assert.deepEqual([status, said.answer], [200, 'ok'], JSON.stringify(said));
  return said.output as { assignment: string; changed: boolean };
}
/** The assignments of a user, oldest first. */
const standing = ({ account }: Someone): string[] => {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', id, coalesce(practice_id::text, 'all'), state, version, given_by), E'\\n'
              ORDER BY given_at, id) FROM identity.practice_assignment WHERE account_id = '${account}'`,
  );
  return said === '' ? [] : said.split('\n');
};
/** What the opener says that a person holds at their next request. */
const opened = ({ token }: Someone): string =>
  sql(`BEGIN; SELECT every_practice, practices FROM platform.scope_begin('${token}'); ROLLBACK;`)
    .split('\n')
    .filter((line) => line.includes('|'))
    .join('');
const holds = (...practices: string[]): string => `f|{${practices.sort().join(',')}}`;
/** Every event of a person's session: its action, outcome, subject and further values. */
const eventsBy = ({ token }: Someone): string[] => {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', e.action, e.outcome, e.record_type, r.subject_id, e.detail::text), E'\\n' ORDER BY e.id)
       FROM audit.event e
       LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
      WHERE e.session_id = (SELECT id FROM identity.session WHERE identifier_hash =
              decode('${createHash('sha256').update(token).digest('hex')}', 'hex'))`,
  );
  return said === '' ? [] : said.split('\n');
};
/** An administrator with a session of their own, so that a test reads its own events alone. */
const newAdmin = (): Someone => released.person(firm, ['firm_administrator'], []);

test('practice operations: both are declared, with files and without, and each as its rule says [FR-P2-004, FR-P2-085, ADR-006]', () => {
  for (const [some, theirs] of [
    [operationsWith(null), actionsWith(false)],
    [operations, actions],
  ] as const) {
    const registry = catalogue(some, theirs);
    assert.ok(registry.ok);
    for (const [name, action] of [
      [give, 'practice.assigned'],
      [take, 'practice.unassigned'],
    ] as const) {
      const entry = registry.find(name);
      assert.ok(entry);
      assert.deepEqual(
        [entry.kind, entry.permission, entry.audit, entry.activity, entry.idempotency],
        ['change', 'practice.assign', { action }, true, 'client_key'],
      );
      const { account: id } = other.user;
      assert.deepEqual(entry.target({ user_account: id, practice: p1 }), {
        firm: true,
        records: [{ type: 'account', id }],
      });
      assert.deepEqual(
        [entry.runsIn, entry.callers],
        [['setup', 'active', 'suspended_contract'], ['session']],
      );
      assert.deepEqual(
        [entry.freshness, entry.secondPerson, entry.proof, entry.agent],
        ['none', 'none', 'none', 'never'],
      );
    }
  }
});

test('practice.assign: the user holds the practice at the next request, and the event names both [FR-P2-004, FR-P2-061, SR-P2-054]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  assert.equal(opened(whom), holds());
  const { assignment, changed } = wrote(
    await ask(give, by, { user_account: whom.account, practice: p1 }),
  );
  assert.equal(changed, true);
  assert.deepEqual(standing(whom), [`${assignment} ${String(p1)} in_force 1 ${by.account}`]);
  assert.equal(opened(whom), holds(String(p1)));
  assert.deepEqual(eventsBy(by), [
    `practice.assigned done account ${whom.account} {"all": false, "changed": true, "practice": "${String(p1)}"}`,
  ]);
});

test('practice.assign: every practice is told as such, reaches one made later, and leaves the named one [FR-P2-004, FR-P2-062, SR-P2-054]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const named = wrote(await ask(give, by, { user_account: whom.account, practice: p1 }));
  const all = wrote(await ask(give, by, { user_account: whom.account, all: true }));
  assert.match(opened(whom), /^t\|/);
  // It ends alone, and what is named stands.
  assert.deepEqual(wrote(await ask(take, by, { user_account: whom.account, all: true })), {
    assignment: all.assignment,
    changed: true,
  });
  assert.deepEqual(standing(whom), [
    `${named.assignment} ${String(p1)} in_force 1 ${by.account}`,
    `${all.assignment} all ended 2 ${by.account}`,
  ]);
  assert.equal(opened(whom), holds(String(p1)));
  const event = (word: string, detail: string): string =>
    `practice.${word} done account ${whom.account} ${detail}`;
  assert.deepEqual(eventsBy(by), [
    event('assigned', `{"all": false, "changed": true, "practice": "${String(p1)}"}`),
    event('assigned', '{"all": true, "changed": true}'),
    event('unassigned', '{"all": true, "changed": true}'),
  ]);
});

test('practice.unassign: the user holds the practice no more at the next request [FR-P2-004, ST-P2-007, SR-P2-054]', async (t) => {
  const { ask } = await running(t);
  // One that a hand wrote before, with nobody as its giver.
  const [by, whom] = [newAdmin(), user([String(p1), String(p2)])];
  assert.equal(opened(whom), holds(String(p1), String(p2)));
  const input = { user_account: whom.account, practice: p1 };
  const { assignment, changed } = wrote(await ask(take, by, input));
  assert.equal(changed, true);
  assert.equal(opened(whom), holds(String(p2)));
  assert.ok(standing(whom).includes(`${assignment} ${String(p1)} ended 2`));
  // It does not stand: there is nothing to take away.
  assert.deepEqual(await ask(take, by, input), notFound);
  assert.deepEqual(await ask(take, by, { user_account: whom.account, all: true }), notFound);
  assert.deepEqual(eventsBy(by), [
    `practice.unassigned done account ${whom.account} {"all": false, "changed": true, "practice": "${String(p1)}"}`,
    ...Array<string>(2).fill(`practice.unassigned refused account ${whom.account}`),
  ]);
});

test('practice.assign: what stands is answered with its row, and the event says that nothing changed [FR-P2-004, LD-221]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  for (const what of [{ practice: p1 }, { all: true }]) {
    const input = { user_account: whom.account, ...what };
    const first = wrote(await ask(give, by, input));
    const before = standing(whom);
    assert.deepEqual(wrote(await ask(give, by, input)), { ...first, changed: false });
    assert.deepEqual(standing(whom), before);
  }
  assert.deepEqual(
    eventsBy(by).map((line) => line.replace(/^.*"changed": (\w+).*$/, '$1')),
    ['true', 'false', 'true', 'false'],
  );
});

/** The notices of the acts of a person's session, oldest first: the kind, whom it is about and who reads it. */
const noticesBy = ({ token }: Someone): string[] => {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', n.kind_code, coalesce(n.practice_id::text, 'no practice'), n.subject_type, n.subject_id,
                (SELECT string_agg(d.account_id::text, ',' ORDER BY d.account_id) FROM notice.delivery AS d
                  WHERE d.notification_id = n.id)), E'\\n' ORDER BY n.id)
       FROM notice.notification AS n JOIN audit.event AS e ON e.id::text = n.source_key AND e.firm_id = n.firm_id
      WHERE e.session_id = (SELECT id FROM identity.session WHERE identifier_hash =
              decode('${createHash('sha256').update(token).digest('hex')}', 'hex'))`,
  );
  return said === '' ? [] : said.split('\n');
};
/** A firm of its own, so that who is told is written here whole: its practice and administrators. */
function smallFirm(): { practice: string; admins: Someone[]; person: () => Someone } {
  const { id, practices } = released.firm('active');
  const admin = (): Someone => released.person(id, ['firm_administrator'], []);
  return {
    practice: practices[0] ?? '',
    admins: [admin(), admin(), admin()],
    person: () => released.person(id, ['biller'], []),
  };
}
const readers = (...whom: (Someone | undefined)[]): string =>
  whom
    .map((one) => one?.account)
    .sort()
    .join(',');
const countOfNotices = (): string =>
  sql('SELECT (SELECT count(*) FROM notice.notification), (SELECT count(*) FROM notice.delivery)');

test('practice operations: the user and the other administrators are told of each change, once, and nobody of what changed nothing [FR-P2-081, FR-P5-005, LD-224]', async (t) => {
  const { ask, output } = await running(t);
  const { practice, admins, person } = smallFirm();
  const [by, second, third] = admins;
  assert.ok(by);
  const whom = person();
  person();
  sql(`UPDATE identity.account SET state = 'suspended' WHERE id = '${String(second?.account)}'`);
  const told = `NT-09 no practice account ${whom.account} ${readers(whom, second, third)}`;
  const key = randomUUID();
  const one = { user_account: whom.account, practice };
  const all = { user_account: whom.account, all: true };
  wrote(await ask(give, by, one, key));
  assert.deepEqual(noticesBy(by), [told]);
  // What stands already, what is sent again and what is refused tell nobody.
  assert.equal(wrote(await ask(give, by, one)).changed, false);
  assert.equal((await ask(give, by, one, key)).said.replayed, true);
  assert.deepEqual(await ask(take, by, all), notFound);
  assert.deepEqual(await ask(give, by, { user_account: by.account, practice }), refused);
  assert.deepEqual(noticesBy(by), [told]);
  for (const [operation, input] of [
    [give, all],
    [take, one],
    [take, all],
  ] as const) {
    wrote(await ask(operation, by, input));
  }
  assert.deepEqual(noticesBy(by), Array(4).fill(told));
  // Another administrator who is the user of the act has one entry of it, not two.
  wrote(await ask(give, by, { user_account: third?.account, practice }));
  assert.equal(
    noticesBy(by).at(-1),
    `NT-09 no practice account ${String(third?.account)} ${readers(second, third)}`,
  );
  assertNotLogged(output(), whom.account, ...eventsOfNotices(by));
});

/** The events that the notices of a person's session are of. */
const eventsOfNotices = ({ token }: Someone): string[] => {
  const ids = sql(
    `SELECT string_agg(DISTINCT n.source_key, ',') FROM notice.notification AS n
       JOIN audit.event AS e ON e.id::text = n.source_key
      WHERE e.session_id = (SELECT id FROM identity.session WHERE identifier_hash =
              decode('${createHash('sha256').update(token).digest('hex')}', 'hex'))`,
  );
  assert.notEqual(ids, '');
  return ids.split(',');
};
/** Neither whom a notice is about nor the event it is of, in the whole of a log. */
function assertNotLogged(log: string, ...ids: string[]): void {
  assert.ok(log.includes('"code"'), 'there is a log');
  assert.deepEqual(
    ids.filter((id) => log.includes(id)),
    [],
  );
}

test('practice operations: the change and its notice are one, and neither stands without the other [FR-P5-005, LD-224]', async (t) => {
  const { ask, output } = await running(t);
  const { practice, admins, person } = smallFirm();
  const [by] = admins;
  assert.ok(by);
  const whom = person();
  const input = { user_account: whom.account, practice };
  const before = countOfNotices();
  const fails = async (): Promise<void> => {
    const { status, said } = await ask(give, by, input);
    assert.deepEqual([status, said.answer], [500, 'failed']);
    assert.deepEqual([standing(whom), noticesBy(by), countOfNotices()], [[], [], before]);
  };
  // The notice cannot be raised.
  sql(`UPDATE notice.kind_recipient SET state = 'withdrawn' WHERE kind_code = 'NT-09'`);
  try {
    await fails();
  } finally {
    sql(`UPDATE notice.kind_recipient SET state = 'in_force' WHERE kind_code = 'NT-09'`);
  }
  // The log says why by a name, and nothing of the notice (SR-P5-09). The event it was of is
  // gone with the act, so no identifier at all may stand in the lines of the operation.
  const lines = output()
    .split('\n')
    .filter((line) => line.includes('"op":"practice.assign"'));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /"code":"operation\.failed".*"reason":"notice_not_ready"/);
  assert.doesNotMatch(lines[0] ?? '', /[0-9a-f]{8}-[0-9a-f]{4}-/);
  assertNotLogged(output(), whom.account);
  // It was raised, and the act fails after it: with what is kept of its key.
  sql(`CREATE FUNCTION public.stop_for_test() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'data_exception'; END $$;
       CREATE TRIGGER stop_for_test BEFORE INSERT ON platform.request_key_outcome
         FOR EACH ROW EXECUTE FUNCTION public.stop_for_test();`);
  try {
    await fails();
  } finally {
    sql(
      `DROP TRIGGER stop_for_test ON platform.request_key_outcome; DROP FUNCTION public.stop_for_test();`,
    );
  }
  wrote(await ask(give, by, input));
  assert.equal(noticesBy(by).length, 1);
});

test('practice operations: a change that is sent again is answered as it was, and its event says so [FR-P2-004, ADR-040]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const input = { user_account: whom.account, practice: p1 };
  const keys = [randomUUID(), randomUUID()];
  const { assignment } = wrote(await ask(give, by, input, keys[0]));
  const again: Answered = {
    status: 200,
    said: { answer: 'ok', replayed: true, made: { assignment } },
  };
  assert.deepEqual(await ask(give, by, input, keys[0]), again);
  wrote(await ask(take, by, input, keys[1]));
  assert.deepEqual(await ask(take, by, input, keys[1]), again);
  // The first key again gives nothing back that was taken away since.
  assert.deepEqual(await ask(give, by, input, keys[0]), again);
  assert.deepEqual(standing(whom), [`${assignment} ${String(p1)} ended 2 ${by.account}`]);
  assert.equal(
    eventsBy(by).filter((line) => line.endsWith(` account ${whom.account} {"replay": true}`))
      .length,
    3,
  );
  assert.equal(eventsBy(by).length, 5);
  const reused = await ask(give, by, { ...input, practice: p2 }, keys[0]);
  assert.deepEqual([reused.status, reused.said.answer], [422, 'key_reused']);
});

test('practice operations: nobody changes their own, and only the log says why [FR-P2-085]', async (t) => {
  const { ask, output } = await running(t);
  const by = released.person(firm, ['firm_administrator'], [String(p1)]);
  const before = standing(by);
  const inputs = [
    [give, { practice: p2 }],
    [give, { all: true }],
    [take, { practice: p1 }],
    [take, { all: true }],
  ] as const;
  for (const [operation, what] of inputs) {
    // In whatever letters the account is written.
    for (const account of [by.account, by.account.toUpperCase()]) {
      assert.deepEqual(await ask(operation, by, { user_account: account, ...what }), refused);
    }
  }
  assert.deepEqual(standing(by), before);
  const lines = output()
    .split('\n')
    .filter((line) => line.includes('own_rights'));
  assert.equal(lines.length, 8);
  for (const line of lines) {
    const { code, answer, reason } = JSON.parse(line) as Record<string, unknown>;
    assert.deepEqual([code, answer, reason], ['operation.refused', 'refused', 'own_rights']);
  }
  assert.deepEqual(eventsBy(by), [
    ...Array<string>(4).fill(`practice.assigned refused account ${by.account}`),
    ...Array<string>(4).fill(`practice.unassigned refused account ${by.account}`),
  ]);
});

test('practice operations: whoever is no user of the firm, and what is no practice of it, are one answer [FR-P2-001, FR-P2-004]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const [client, gone, nobody] = [randomUUID(), randomUUID(), randomUUID()];
  sql(`INSERT INTO identity.account (id, firm_id, kind, state) VALUES
         ('${client}', '${firm}', 'client_user', 'active'), ('${gone}', '${firm}', 'firm_user', 'deactivated')`);
  const before = sql('SELECT count(*) FROM identity.practice_assignment');
  for (const account of [other.user.account, client, gone, nobody]) {
    for (const what of [{ practice: p1 }, { all: true }]) {
      for (const operation of [give, take]) {
        assert.deepEqual(await ask(operation, by, { user_account: account, ...what }), notFound);
      }
    }
  }
  for (const practice of [other.practice, nobody]) {
    for (const operation of [give, take]) {
      const input = { user_account: whom.account, practice };
      assert.deepEqual(await ask(operation, by, input), notFound);
    }
  }
  assert.equal(sql('SELECT count(*) FROM identity.practice_assignment'), before);
  // The event names whoever was asked for, and nothing says whether another firm has them.
  const words = ['practice.assigned', 'practice.unassigned'];
  assert.deepEqual(
    eventsBy(by),
    [
      ...[other.user.account, client, gone, nobody].flatMap((id) => [id, id]),
      ...[whom.account, whom.account],
    ].flatMap((id) => words.map((word) => `${word} refused account ${id}`)),
  );
});

test('practice operations: without the permission they are refused, whoever is named [FR-P2-004, SR-P2-050]', async (t) => {
  const { ask } = await running(t);
  const whom = user([String(p1)]);
  const before = standing(whom);
  for (const roles of [['manager'], ['biller'], ['compliance_reviewer'], []]) {
    const by = released.person(firm, roles, 'every');
    const asked = [
      [give, whom.account],
      [take, whom.account],
      [give, by.account],
      [give, other.user.account],
    ] as const;
    for (const [operation, account] of asked) {
      const input = { user_account: account, practice: p1 };
      assert.deepEqual(await ask(operation, by, input), refused, String(roles));
    }
    assert.deepEqual(
      eventsBy(by),
      asked.map(
        ([operation, id]) =>
          `practice.${operation === give ? 'assigned' : 'unassigned'} refused account ${id}`,
      ),
    );
  }
  assert.deepEqual(standing(whom), before);
});

test('practice operations: one practice or every one is named, and nothing else is taken [FR-P2-062, SR-P2-010]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const named = { user_account: whom.account };
  for (const operation of [give, take]) {
    for (const input of [
      named,
      { ...named, practice: p1, all: true },
      { ...named, all: false },
      { ...named, practice: p1, all: false },
      { ...named, practice: null },
      { ...named, practice: 'all' },
      { ...named, practice: `${String(p1)} ` },
      { user_account: 'nobody', practice: p1 },
      { practice: p1 },
      { ...named, practice: p1, given_by: by.account },
    ]) {
      const { status, said } = await ask(operation, by, input);
      assert.deepEqual([status, said.answer], [400, 'invalid_input'], JSON.stringify(input));
    }
  }
  assert.deepEqual([standing(whom), eventsBy(by)], [[], []]);
});

test('practice operations: requests at once for one user give what one after the other would, 20 times [FR-P2-004, ADR-055]', async (t) => {
  const { ask } = await running(t);
  const [one, two] = [newAdmin(), newAdmin()];
  for (let round = 0; round < 20; round += 1) {
    const whom = user();
    const input = { user_account: whom.account, practice: p1 };
    const both = (await Promise.all([one, two].map((by) => ask(give, by, input)))).map(wrote);
    assert.deepEqual(both.map(({ changed }) => changed).sort(), [false, true], String(round));
    assert.equal(both[0]?.assignment, both[1]?.assignment);
    assert.equal(standing(whom).length, 1);

    const [taken, again] = await Promise.all([ask(take, one, input), ask(give, two, input)]);
    assert.equal(wrote(taken).changed, true);
    const isNew = wrote(again).changed;
    assert.equal(opened(whom), isNew ? holds(String(p1)) : holds());
    assert.equal(standing(whom).length, isNew ? 2 : 1);
  }
  const changed = [one, two].flatMap(eventsBy).filter((line) => line.includes('"changed": true'));
  assert.equal(changed.filter((line) => line.startsWith('practice.unassigned')).length, 20);
});

test('practice.assign: an administrator who loses the role is refused at the next request [ST-P2-007, FR-P2-004]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  wrote(await ask(give, by, { user_account: whom.account, practice: p1 }));
  sql(
    `UPDATE identity.role_grant SET state = 'ended', ended_at = now() WHERE account_id = '${by.account}'`,
  );
  assert.deepEqual(await ask(give, by, { user_account: whom.account, practice: p2 }), refused);
  assert.deepEqual(await ask(take, by, { user_account: whom.account, practice: p1 }), refused);
  assert.equal(standing(whom).length, 1);
});

test('practice operations: a token of nobody is signed out, and a firm that may not run them says so [FR-P2-004, ST-P2-007]', async (t) => {
  const { ask } = await running(t);
  const input = { user_account: other.user.account, all: true };
  const stranger = { account: '', token: randomBytes(32).toString('base64url') };
  assert.equal((await ask(give, stranger, input)).said.answer, 'signed_out');
  const { id } = released.firm();
  const [by, whom] = [released.person(id, ['firm_administrator'], []), released.person(id, [], [])];
  for (const [state, answer] of [
    ['setup', 'ok'],
    ['suspended_contract', 'ok'],
    ['suspended_security', 'firm_state'],
    ['leaving', 'firm_state'],
  ] as const) {
    sql(`UPDATE identity.firm SET state = '${state}' WHERE id = '${id}'`);
    const { said } = await ask(give, by, { user_account: whom.account, all: true });
    assert.equal(said.answer, answer, state);
  }
});
