import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { access, catalogue, rows } from '@rcm/catalogue';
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

/** The rows of this build, as a release brings them. */
function shipped(): ReturnType<typeof rows> {
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  return rows(registry);
}

before(async () => {
  released = await releasedDatabase(server);
  await bringRows(server, released.database, { ...shipped(), access: withHelper });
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

const [giveRole, endRole] = ['user.role.give', 'user.role.end'];
const administrator = 'firm_administrator';
/** The nine roles of a firm, by hand: a role more is a line more here. */
const nine = [
  ...['biller', 'payment_poster', 'coder', 'quality_auditor', 'client_account_manager'],
  ...['team_lead', 'manager', administrator, 'compliance_reviewer'],
];
/**
 * Those of them that one person gives: none. Each holds a permission that only two people give
 * (FR-P2-128), so one administrator gives no role that the product brings until a second can
 * confirm it.
 */
const ofOnePerson: string[] = [];

/** A permission and a role that the release of these tests brings, and that one person may give. */
const harmless = {
  ...{ name: 'sample.note.read', group: 'read', dataClass: 'C2', grantable: 'yes' },
  ...{ agent: false, secondPerson: false, allows: 'Invented' },
};
const helper = 'sample_helper';
const ofHelper = (secondPerson = false) => [
  { role: helper, permission: harmless.name, mark: 'firm', secondPerson: false },
  { role: helper, permission: 'practice.view', mark: 'assigned', secondPerson },
];
const withHelper = {
  permissions: [...access.permissions, harmless],
  roles: [...access.roles, { code: helper, side: 'firm', name: 'Helper' }],
  cells: [...access.cells, ...ofHelper()],
};

/** The grant that a call answered with, and whether it wrote it. */
function granted({ status, said }: Answered): { role_grant: string; changed: boolean } {
  assert.deepEqual([status, said.answer], [200, 'ok'], JSON.stringify(said));
  return said.output as { role_grant: string; changed: boolean };
}
/** The grants of a user, oldest first. */
const grantsOf = ({ account }: Someone): string[] => {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', id, role_code, state, version, given_by, catalogue_release), E'\\n'
              ORDER BY given_at, id) FROM identity.role_grant WHERE account_id = '${account}'`,
  );
  return said === '' ? [] : said.split('\n');
};
/** What a person may at their next request, each with how far it reaches, as the opener says. */
const maysOf = ({ token }: Someone): string[] =>
  sql(
    `BEGIN; SELECT 'may ' || p || ' ' || m FROM platform.scope_begin('${token}') s, unnest(s.permissions, s.marks) AS u (p, m); ROLLBACK;`,
  )
    .split('\n')
    .filter((line) => line.startsWith('may '))
    .map((line) => line.slice(4))
    .sort();
const cellsOf = (role: string): string[] =>
  access.cells
    .filter((cell) => cell.role === role)
    .map(({ permission, mark }) => `${permission} ${mark}`)
    .sort();
/** Why the log says that calls were refused, in their order. */
const reasonsIn = (output: string): unknown[] =>
  output
    .split('\n')
    .filter((line) => line.includes('operation.refused'))
    .map((line) => (JSON.parse(line) as { reason?: unknown }).reason ?? null);

test('role operations: both are declared, with files and without, and each as its rule says [FR-P2-029, FR-P2-085, ADR-006]', () => {
  for (const [some, theirs] of [
    [operationsWith(null), actionsWith(false)],
    [operations, actions],
  ] as const) {
    const registry = catalogue(some, theirs);
    assert.ok(registry.ok);
    for (const [name, action] of [
      [giveRole, 'user.role.given'],
      [endRole, 'user.role.ended'],
    ] as const) {
      const entry = registry.find(name);
      assert.ok(entry);
      assert.deepEqual(
        [entry.kind, entry.permission, entry.audit, entry.activity, entry.idempotency],
        ['change', 'user.role.assign', { action }, true, 'client_key'],
      );
      const { account: id } = other.user;
      assert.deepEqual(entry.target({ user_account: id, user_role: 'coder' }), {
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

test('user.role.give: the user holds the cells of the role at the next request, and the event names both [FR-P2-027, FR-P2-029, SR-P2-054, FR-P3-003]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  assert.deepEqual(maysOf(whom), []);
  const { role_grant: id, changed } = granted(
    await ask(giveRole, by, { user_account: whom.account, user_role: helper }),
  );
  assert.equal(changed, true);
  assert.deepEqual(grantsOf(whom), [`${id} ${helper} in_force 1 ${by.account} a1b2c3d`]);
  assert.deepEqual(maysOf(whom), ['practice.view assigned', 'sample.note.read firm']);
  const event = (word: string, detail: string): string =>
    `user.role.${word} done account ${whom.account} ${detail}`;
  assert.deepEqual(eventsBy(by), [event('given', '{"role": "sample_helper", "changed": true}')]);
  assert.equal(
    sql(
      `SELECT DISTINCT actor_roles FROM audit.event WHERE action = 'user.role.given' AND outcome = 'done'`,
    ),
    '{firm_administrator}',
  );
  // What stands is answered with its row; taken away, and given again, it is another.
  const input = { user_account: whom.account, user_role: helper };
  assert.deepEqual(granted(await ask(giveRole, by, input)), { role_grant: id, changed: false });
  assert.deepEqual(granted(await ask(endRole, by, input)), { role_grant: id, changed: true });
  assert.deepEqual(maysOf(whom), []);
  assert.deepEqual(await ask(endRole, by, input), notFound);
  const again = granted(await ask(giveRole, by, input));
  assert.notEqual(again.role_grant, id);
  assert.deepEqual(grantsOf(whom), [
    `${id} ${helper} ended 2 ${by.account} a1b2c3d`,
    `${again.role_grant} ${helper} in_force 1 ${by.account} a1b2c3d`,
  ]);
  assert.deepEqual(eventsBy(by).slice(1), [
    event('given', '{"role": "sample_helper", "changed": false}'),
    event('ended', '{"role": "sample_helper", "changed": true}'),
    `user.role.ended refused account ${whom.account}`,
    event('given', '{"role": "sample_helper", "changed": true}'),
  ]);
});

test('role operations: the user and the other administrators are told of each change, once, and nobody of what changed nothing [FR-P2-081, FR-P5-005, LD-224]', async (t) => {
  const { ask, output } = await running(t);
  const { admins, person } = smallFirm();
  const [by, second, third] = admins;
  assert.ok(by);
  const whom = person();
  const told = `NT-09 no practice account ${whom.account} ${readers(whom, second, third)}`;
  const input = { user_account: whom.account, user_role: helper };
  const key = randomUUID();
  granted(await ask(giveRole, by, input, key));
  assert.deepEqual(noticesBy(by), [told]);
  // What stands already, what is sent again and what is refused tell nobody.
  assert.equal(granted(await ask(giveRole, by, input)).changed, false);
  assert.equal((await ask(giveRole, by, input, key)).said.replayed, true);
  assert.deepEqual(await ask(giveRole, by, { ...input, user_role: 'coder' }), refused);
  assert.deepEqual(await ask(endRole, by, { ...input, user_role: 'coder' }), notFound);
  assert.deepEqual(await ask(giveRole, by, { ...input, user_account: by.account }), refused);
  assert.deepEqual(noticesBy(by), [told]);
  assert.equal(granted(await ask(endRole, by, input)).changed, true);
  assert.deepEqual(noticesBy(by), [told, told]);

  // An administrator whose role ends is told as the user of the act, and once.
  const fourth = released.person(
    sql(`SELECT firm_id FROM identity.account WHERE id = '${by.account}'`),
    [administrator],
    [],
  );
  granted(await ask(endRole, by, { user_account: fourth.account, user_role: administrator }));
  assert.equal(
    noticesBy(by).at(-1),
    `NT-09 no practice account ${fourth.account} ${readers(fourth, second, third)}`,
  );
  assertNotLogged(output(), whom.account, fourth.account, ...eventsOfNotices(by));
});

test('user.role.give: of the nine roles one person gives none, for each holds what only two people give [FR-P2-029, FR-P2-128, SR-P2-057, LD-226]', async (t) => {
  const { ask, output } = await running(t);
  const by = newAdmin();
  assert.deepEqual(
    access.roles.filter(({ side }) => side === 'firm').map(({ code }) => code),
    nine,
  );
  // Role by role from the released cells and permissions, beside what the database answers.
  const ofTwo = new Set(
    withHelper.permissions.filter(({ secondPerson }) => secondPerson).map(({ name }) => name),
  );
  const mayBeGiven = (role: string): boolean =>
    role !== administrator &&
    withHelper.cells
      .filter((cell) => cell.role === role)
      .every(({ permission, secondPerson }) => !secondPerson && !ofTwo.has(permission));
  assert.deepEqual(nine.filter(mayBeGiven), ofOnePerson);
  // Four of them by the list alone: no cell of theirs asks for a second person.
  assert.deepEqual(
    nine.filter((role) => !access.cells.some((cell) => cell.role === role && cell.secondPerson)),
    ['payment_poster', 'coder', 'quality_auditor', 'client_account_manager'],
  );
  for (const role of [...nine, helper]) {
    const whom = user();
    const said = await ask(giveRole, by, { user_account: whom.account, user_role: role });
    if (mayBeGiven(role)) {
      assert.equal(granted(said).changed, true, role);
    } else {
      assert.deepEqual(said, refused, role);
      assert.deepEqual([grantsOf(whom), maysOf(whom)], [[], []], role);
      assert.equal(eventsBy(by).at(-1), `user.role.given refused account ${whom.account}`);
    }
  }
  assert.deepEqual(reasonsIn(output()), Array(9).fill('second_person'));
  assert.equal(sql(`SELECT count(*) FROM audit.event e WHERE e::text LIKE '%second_person%'`), '0');
});

test('user.role.give: a role that a release makes one of two people is given by nobody alone from then on [FR-P2-029, FR-P2-128, FR-P2-131]', async (t) => {
  const { ask } = await running(t);
  const [by, before] = [newAdmin(), user()];
  const input = (whom: Someone) => ({ user_account: whom.account, user_role: helper });
  granted(await ask(giveRole, by, input(before)));
  const [stands] = grantsOf(before);
  for (const next of [
    // By a cell of the role, or by what is said of a permission that it holds.
    { ...withHelper, cells: [...access.cells, ...ofHelper(true)] },
    { ...withHelper, permissions: [...access.permissions, { ...harmless, secondPerson: true }] },
  ]) {
    await bringRows(server, released.database, { ...shipped(), access: next });
    try {
      const later = user();
      assert.deepEqual(await ask(giveRole, by, input(later)), refused);
      // What was given before stands.
      assert.deepEqual([grantsOf(before), grantsOf(later)], [[stands], []]);
      assert.ok(maysOf(before).includes('sample.note.read firm'));
    } finally {
      await bringRows(server, released.database, { ...shipped(), access: withHelper });
    }
  }
  granted(await ask(giveRole, by, input(user())));
});

test('user.role.end: one person takes away each of the nine roles, and the next request has none of its permissions [FR-P2-128, ST-P2-007, SR-P2-054]', async (t) => {
  const { ask } = await running(t);
  const by = newAdmin();
  // One who stays, so that two do.
  newAdmin();
  const { account, token } = released.person(firm, nine, []);
  const whom = { account, token };
  for (const [at, role] of nine.entries()) {
    assert.equal(
      granted(await ask(endRole, by, { user_account: account, user_role: role })).changed,
      true,
    );
    const left = nine.slice(at + 1);
    assert.deepEqual(
      new Set(maysOf(whom).map((may) => may.split(' ')[0])),
      new Set(left.flatMap(cellsOf).map((may) => may.split(' ')[0])),
      role,
    );
  }
  assert.deepEqual(
    eventsBy(by),
    nine.map(
      (role) => `user.role.ended done account ${account} {"role": "${role}", "changed": true}`,
    ),
  );
});

test('user.role.end: of the administrators of a firm the last two stay, and only the log says why [FR-P1-032]', async (t) => {
  const { ask, output } = await running(t);
  const { id } = released.firm();
  const [one, two, three] = [1, 2, 3].map(() => released.person(id, [administrator], [])) as [
    Someone,
    Someone,
    Someone,
  ];
  const ends = (by: Someone, whom: Someone) =>
    ask(endRole, by, { user_account: whom.account, user_role: administrator });
  assert.equal(granted(await ends(one, three)).changed, true);
  assert.deepEqual(await ends(one, two), refused);
  // Whoever lost the role takes nothing away any more.
  assert.deepEqual(await ends(three, two), refused);
  sql(`UPDATE identity.firm SET state = 'setup' WHERE id = '${id}'`);
  assert.equal(granted(await ends(one, two)).changed, true);
  assert.deepEqual(reasonsIn(output()), ['last_administrators', 'permission']);
  const done = '{"role": "firm_administrator", "changed": true}';
  assert.deepEqual(eventsBy(one), [
    `user.role.ended done account ${three.account} ${done}`,
    `user.role.ended refused account ${two.account}`,
    `user.role.ended done account ${two.account} ${done}`,
  ]);
});

test('role operations: nobody changes their own, also where three administer the firm, and only the log says why [FR-P2-085]', async (t) => {
  const { ask, output } = await running(t);
  const { id } = released.firm();
  const by = released.person(id, [administrator, 'coder'], []);
  for (let beside = 0; beside < 2; beside += 1) released.person(id, [administrator], []);
  const before = grantsOf(by);
  const asked = [
    [giveRole, 'payment_poster'],
    [giveRole, 'coder'],
    [giveRole, administrator],
    [endRole, 'coder'],
    [endRole, administrator],
  ] as const;
  for (const [operation, role] of asked) {
    // In whatever letters the account is written.
    for (const user_account of [by.account, by.account.toUpperCase()]) {
      assert.deepEqual(await ask(operation, by, { user_account, user_role: role }), refused, role);
    }
  }
  assert.deepEqual(grantsOf(by), before);
  assert.deepEqual(reasonsIn(output()), Array(10).fill('own_rights'));
  assert.deepEqual(
    eventsBy(by),
    asked.flatMap(([operation]) =>
      Array<string>(2).fill(
        `user.role.${operation === giveRole ? 'given' : 'ended'} refused account ${by.account}`,
      ),
    ),
  );
});

test('role operations: whoever is no user of the firm, and what is no role of one, are one answer [FR-P2-001, FR-P2-090]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const [client, gone, nobody] = [randomUUID(), randomUUID(), randomUUID()];
  sql(`INSERT INTO identity.account (id, firm_id, kind, state) VALUES
         ('${client}', '${firm}', 'client_user', 'active'), ('${gone}', '${firm}', 'firm_user', 'deactivated')`);
  const before = sql('SELECT count(*) FROM identity.role_grant');
  const asked = [
    ...[other.user.account, client, gone, nobody].map((id) => [id, 'coder'] as const),
    ...['no_such_role', 'client_user', 'support'].map((role) => [whom.account, role] as const),
  ];
  for (const [user_account, role] of asked) {
    for (const operation of [giveRole, endRole]) {
      assert.deepEqual(await ask(operation, by, { user_account, user_role: role }), notFound, role);
    }
  }
  assert.equal(sql('SELECT count(*) FROM identity.role_grant'), before);
  assert.deepEqual(
    eventsBy(by),
    asked.flatMap(([id]) =>
      ['given', 'ended'].map((word) => `user.role.${word} refused account ${id}`),
    ),
  );
});

test('role operations: without the permission they are refused, whoever is named [FR-P2-029, SR-P2-050]', async (t) => {
  const { ask, output } = await running(t);
  const whom = released.person(firm, ['coder'], []);
  const before = grantsOf(whom);
  for (const roles of [['manager', 'team_lead'], ['compliance_reviewer'], []]) {
    const by = released.person(firm, roles, 'every');
    for (const user_account of [whom.account, by.account, other.user.account]) {
      for (const operation of [giveRole, endRole]) {
        assert.deepEqual(await ask(operation, by, { user_account, user_role: 'coder' }), refused);
      }
    }
  }
  assert.deepEqual(grantsOf(whom), before);
  assert.deepEqual(reasonsIn(output()), Array(18).fill('permission'));
});

test('role operations: a user and a role are named, and nothing else is taken [SR-P2-010]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const named = { user_account: whom.account };
  for (const operation of [giveRole, endRole]) {
    for (const input of [
      named,
      { ...named, user_role: null },
      { ...named, user_role: '' },
      { ...named, user_role: 'c'.repeat(41) },
      { ...named, user_role: 'Coder' },
      { ...named, user_role: 'coder ' },
      { ...named, user_role: 'coder\n' },
      { ...named, user_role: ['coder'] },
      { ...named, role: 'coder' },
      { user_account: 'nobody', user_role: 'coder' },
      { user_role: 'coder' },
      { ...named, user_role: 'coder', given_by: by.account },
    ]) {
      const { status, said } = await ask(operation, by, input);
      assert.deepEqual([status, said.answer], [400, 'invalid_input'], JSON.stringify(input));
    }
    // As long as a code may be.
    assert.deepEqual(await ask(operation, by, { ...named, user_role: 'c'.repeat(40) }), notFound);
  }
  assert.deepEqual([grantsOf(whom), eventsBy(by).length], [[], 2]);
});

test('role operations: a change that is sent again is answered as it was, and its event says so [FR-P2-027, ADR-040]', async (t) => {
  const { ask } = await running(t);
  const [by, whom] = [newAdmin(), user()];
  const input = { user_account: whom.account, user_role: helper };
  const keys = [randomUUID(), randomUUID()];
  const { role_grant } = granted(await ask(giveRole, by, input, keys[0]));
  const again: Answered = {
    status: 200,
    said: { answer: 'ok', replayed: true, made: { role_grant } },
  };
  assert.deepEqual(await ask(giveRole, by, input, keys[0]), again);
  granted(await ask(endRole, by, input, keys[1]));
  assert.deepEqual(await ask(endRole, by, input, keys[1]), again);
  // The first key again gives nothing back that was taken away since.
  assert.deepEqual(await ask(giveRole, by, input, keys[0]), again);
  assert.deepEqual(grantsOf(whom), [`${role_grant} ${helper} ended 2 ${by.account} a1b2c3d`]);
  assert.equal(eventsBy(by).filter((line) => line.endsWith(' {"replay": true}')).length, 3);
  assert.equal(eventsBy(by).length, 5);
});

test('role operations: requests at once give what one after the other would, 20 times [FR-P2-027, FR-P1-032, ADR-055]', async (t) => {
  const { ask } = await running(t);
  const [one, two] = [newAdmin(), newAdmin()];
  for (let round = 0; round < 20; round += 1) {
    const whom = user();
    const input = { user_account: whom.account, user_role: helper };
    const both = (await Promise.all([one, two].map((by) => ask(giveRole, by, input)))).map(granted);
    assert.deepEqual(both.map(({ changed }) => changed).sort(), [false, true], String(round));
    assert.equal(both[0]?.role_grant, both[1]?.role_grant);
    assert.equal(grantsOf(whom).length, 1);

    // Two of the three administrators of a firm take the role from each other.
    const { id } = released.firm();
    const [a, b] = [1, 2, 3].map(() => released.person(id, [administrator], [])) as [
      Someone,
      Someone,
    ];
    const said = await Promise.all([
      ask(endRole, a, { user_account: b.account, user_role: administrator }),
      ask(endRole, b, { user_account: a.account, user_role: administrator }),
    ]);
    assert.deepEqual(said.map(({ status }) => status).sort(), [200, 403], JSON.stringify(said));
  }
});

test('role operations: a firm that may not run them says so [FR-P2-029, ST-P2-007]', async (t) => {
  const { ask } = await running(t);
  const { id } = released.firm();
  const [by, whom] = [released.person(id, [administrator], []), released.person(id, [], [])];
  for (const [state, answer] of [
    ['setup', 'ok'],
    ['suspended_contract', 'ok'],
    ['suspended_security', 'firm_state'],
    ['leaving', 'firm_state'],
  ] as const) {
    sql(`UPDATE identity.firm SET state = '${state}' WHERE id = '${id}'`);
    for (const operation of [giveRole, endRole]) {
      const { said } = await ask(operation, by, { user_account: whom.account, user_role: helper });
      assert.equal(said.answer, answer, state);
    }
  }
});

const [invite, inviteAgain, revoke] = [
  'user.invite',
  'user.invite.again',
  'user.invite.revoke',
] as const;

/** The invitation that a call answered with. */
function invited({ status, said }: Answered): string {
  assert.deepEqual([status, said.answer], [200, 'ok'], JSON.stringify(said));
  const { invitation, ...more } = said.output as { invitation: string };
  assert.deepEqual(more, {});
  return invitation;
}
/** An administrator of a firm of their own, whose day and addresses are no other test's. */
const administratorOf = (id = released.firm().id): Someone & { firm: string } => ({
  ...released.person(id, [administrator], []),
  firm: id,
});
/** The invitations of a firm, oldest first. */
const invitationsOf = (id: string): string[] => {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', id, email_address, coalesce(role_code, 'none'), state, version, invited_by,
              CASE WHEN token_hash IS NULL AND code_hash IS NULL THEN 'unsent' ELSE 'sent' END), E'\\n' ORDER BY invited_at, id)
       FROM identity.invitation WHERE firm_id = '${id}'`,
  );
  return said === '' ? [] : said.split('\n');
};
const conflict: Answered = {
  status: 409,
  said: { answer: 'conflict', words: 'This does not fit what is stored now.' },
};

test('invitation operations: all three are declared, with files and without, and each as its rule says [FR-P1-004, FR-P1-006, ADR-006]', () => {
  for (const [some, theirs] of [
    [operationsWith(null), actionsWith(false)],
    [operations, actions],
  ] as const) {
    const registry = catalogue(some, theirs);
    assert.ok(registry.ok);
    const id = randomUUID();
    const ofOne = { firm: true, records: [{ type: 'invitation', id }] };
    for (const [name, action, input, target] of [
      [invite, 'invitation.made', { email_address: 'a@sample.example' }, { firm: true }],
      [inviteAgain, 'invitation.sent_again', { invitation: id }, ofOne],
      [revoke, 'invitation.revoked', { invitation: id }, ofOne],
    ] as const) {
      const entry = registry.find(name);
      assert.ok(entry);
      assert.deepEqual(
        [entry.kind, entry.permission, entry.audit, entry.activity, entry.idempotency],
        ['change', 'user.invite', { action }, true, 'client_key'],
      );
      assert.deepEqual(entry.target(input), target);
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

test('user.invite: a person is invited by an address in lower case, with a role or none, and the event names no address [FR-P1-003, FR-P1-006, SR-P1-012]', async (t) => {
  const { ask, output } = await running(t);
  const by = administratorOf();
  const without = invited(await ask(invite, by, { email_address: 'A.Whom+One@Sample.Example' }));
  // One that two people give is carried by its name alone.
  const withRole = invited(
    await ask(invite, by, { email_address: 'next@sample.example', user_role: administrator }),
  );
  const own = invited(await ask(invite, by, { email_address: 'own@xn--sample-9ua.example' }));
  assert.deepEqual(invitationsOf(by.firm), [
    `${without} a.whom+one@sample.example none pending 1 ${by.account} unsent`,
    `${withRole} next@sample.example ${administrator} pending 1 ${by.account} unsent`,
    `${own} own@xn--sample-9ua.example none pending 1 ${by.account} unsent`,
  ]);
  assert.deepEqual(eventsBy(by), [
    `invitation.made done invitation ${without} {}`,
    `invitation.made done invitation ${withRole} {"role": "${administrator}"}`,
    `invitation.made done invitation ${own} {}`,
  ]);
  // Neither the trail nor the log knows whom.
  for (const word of ['whom+', 'sample.example', 'xn--']) {
    assert.equal(sql(`SELECT count(*) FROM audit.event e WHERE e::text ILIKE '%${word}%'`), '0');
    assert.ok(!output().toLowerCase().includes(word), word);
  }
  // Nobody has an account or a role by it.
  assert.equal(sql(`SELECT count(*) FROM identity.account WHERE firm_id = '${by.firm}'`), '1');
});

test('user.invite.again and user.invite.revoke: each works while the invitation is open, and the events tell its end [FR-P1-003, FR-P1-004]', async (t) => {
  const { ask } = await running(t);
  const by = administratorOf();
  const address = { email_address: 'a@sample.example' };
  const first = invited(await ask(invite, by, address));
  const input = { invitation: first };
  assert.equal(invited(await ask(inviteAgain, by, input)), first);
  assert.equal(invited(await ask(inviteAgain, by, { invitation: first.toUpperCase() })), first);
  // A second open one of the address is not made, whatever letters it is written in.
  assert.deepEqual(await ask(invite, by, address), conflict);
  assert.deepEqual(await ask(invite, by, { email_address: 'A@SAMPLE.example' }), conflict);
  assert.equal(invited(await ask(revoke, by, input)), first);
  for (const operation of [inviteAgain, revoke]) {
    assert.deepEqual(await ask(operation, by, input), notFound);
  }
  const next = invited(await ask(invite, by, address));
  // Past its time it is open to neither, and another takes its place.
  sql(`UPDATE identity.invitation SET expires_at = now() WHERE id = '${next}'`);
  assert.deepEqual(await ask(inviteAgain, by, { invitation: next }), notFound);
  const last = invited(await ask(invite, by, address));
  const ofBy = `${by.account} unsent`;
  assert.deepEqual(invitationsOf(by.firm), [
    `${first} a@sample.example none revoked 4 ${ofBy}`,
    `${next} a@sample.example none expired 2 ${ofBy}`,
    `${last} a@sample.example none pending 1 ${ofBy}`,
  ]);
  assert.deepEqual(eventsBy(by), [
    `invitation.made done invitation ${first} {}`,
    `invitation.sent_again done invitation ${first} {}`,
    `invitation.sent_again done invitation ${first} {}`,
    ...Array<string>(2).fill('invitation.made refused'),
    `invitation.revoked done invitation ${first} {}`,
    `invitation.sent_again refused invitation ${first}`,
    `invitation.revoked refused invitation ${first}`,
    `invitation.made done invitation ${next} {}`,
    `invitation.sent_again refused invitation ${next}`,
    `invitation.expired done invitation ${next} {"by": "making"}`,
    `invitation.made done invitation ${last} {}`,
  ]);
});

test('invitation operations: one of another firm, one of nobody and a role of no firm are one answer [FR-P2-001, FR-P1-006, FR-P2-090]', async (t) => {
  const { ask } = await running(t);
  const [by, theirs] = [administratorOf(), administratorOf()];
  const ofOthers = invited(await ask(invite, theirs, { email_address: 'a@sample.example' }));
  const before = invitationsOf(theirs.firm);
  const nobody = randomUUID();
  for (const id of [ofOthers, nobody]) {
    for (const operation of [inviteAgain, revoke]) {
      assert.deepEqual(await ask(operation, by, { invitation: id }), notFound);
    }
  }
  for (const role of ['no_such_role', 'client_user', 'support']) {
    const input = { email_address: 'a@sample.example', user_role: role };
    assert.deepEqual(await ask(invite, by, input), notFound, role);
  }
  assert.deepEqual([invitationsOf(theirs.firm), invitationsOf(by.firm)], [before, []]);
  assert.deepEqual(eventsBy(by), [
    ...[ofOthers, nobody].flatMap((id) =>
      ['sent_again', 'revoked'].map((word) => `invitation.${word} refused invitation ${id}`),
    ),
    ...Array<string>(3).fill('invitation.made refused'),
  ]);
});

test('user.invite: an address that another firm has invited, or whose user has an account there, is answered as each other [FR-P1-100, ST-P1-009]', async (t) => {
  const { ask, output } = await running(t);
  const [by, theirs] = [administratorOf(), administratorOf()];
  // No account holds an address yet: the accepted invitation stands in for one that does.
  const accepted = invited(await ask(invite, theirs, { email_address: 'used@sample.example' }));
  sql(
    `UPDATE identity.invitation SET state = 'accepted', account_id = '${theirs.account}' WHERE id = '${accepted}'`,
  );
  const open = invited(await ask(invite, theirs, { email_address: 'open@sample.example' }));
  const logged = output().length;
  const made: string[] = [];
  for (const name of ['unused', 'used', 'open']) {
    const answered = await ask(invite, by, { email_address: `${name}@sample.example` });
    const invitation = invited(answered);
    assert.deepEqual(answered, { status: 200, said: { answer: 'ok', output: { invitation } } });
    made.push(invitation);
  }
  assert.deepEqual(
    invitationsOf(by.firm),
    ['unused', 'used', 'open'].map(
      (name, at) => `${made[at] ?? ''} ${name}@sample.example none pending 1 ${by.account} unsent`,
    ),
  );
  // The other firm sees no difference either.
  assert.ok(
    invitationsOf(theirs.firm).includes(
      `${open} open@sample.example none pending 1 ${theirs.account} unsent`,
    ),
  );
  assert.deepEqual(reasonsIn(output().slice(logged)), []);
});

test('user.invite: the hundredth of a day is made and one more is refused, and only the log says why [ST-P1-020]', async (t) => {
  const { ask, output } = await running(t);
  const by = administratorOf();
  sql(
    `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
     SELECT '${by.firm}', 'n' || n || '@sample.example', 'firm_user', '${by.account}', 'pending', now() + interval '72 hours'
       FROM generate_series(1, 98) n`,
  );
  invited(await ask(invite, by, { email_address: 'one@sample.example' }));
  // Two at once for the last place: one is made.
  const both = await Promise.all(
    ['two', 'three'].map((name) => ask(invite, by, { email_address: `${name}@sample.example` })),
  );
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 403], JSON.stringify(both));
  assert.deepEqual(await ask(invite, by, { email_address: 'four@sample.example' }), refused);
  assert.equal(invitationsOf(by.firm).length, 100);
  assert.deepEqual(reasonsIn(output()), ['limit', 'limit']);
  assert.equal(
    sql(
      `SELECT count(*) FROM audit.event e WHERE e.firm_id = '${by.firm}' AND e::text LIKE '%limit%'`,
    ),
    '0',
  );
});

test('invitation operations: without the permission they are refused, whatever is named [FR-P1-006, SR-P2-050]', async (t) => {
  const { ask, output } = await running(t);
  const admin = administratorOf();
  const id = invited(await ask(invite, admin, { email_address: 'a@sample.example' }));
  const before = invitationsOf(admin.firm);
  for (const roles of [['manager', 'team_lead'], ['compliance_reviewer'], []]) {
    const by = released.person(admin.firm, roles, 'every');
    for (const [operation, input] of [
      [invite, { email_address: 'b@sample.example' }],
      [inviteAgain, { invitation: id }],
      [revoke, { invitation: id }],
      [revoke, { invitation: randomUUID() }],
    ] as const) {
      assert.deepEqual(await ask(operation, by, input), refused, String(roles));
    }
  }
  assert.deepEqual(invitationsOf(admin.firm), before);
  assert.deepEqual(reasonsIn(output()), Array(12).fill('permission'));
});

test('invitation operations: an address is of the form of one, and nothing else is taken [FR-P1-003, SR-P2-010]', async (t) => {
  const { ask } = await running(t);
  const by = administratorOf();
  const at = '@sample.example';
  const longest = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  const invalid = async (operation: string, input: unknown): Promise<void> => {
    const { status, said } = await ask(operation, by, input);
    assert.deepEqual([status, said.answer], [400, 'invalid_input'], JSON.stringify(input));
  };
  for (const address of [
    ...['', 'a', at, 'a@', 'a@sample', 'a@sample.', `a@b${at}`, `a@${at}`, 'sample.example'],
    ...[`${longest}d`, ` a${at}`, `a${at} `, `a b${at}`, `a\t${at}`, `a\u0000${at}`, `a${at}\n`],
    ...[`a\u007f${at}`, `a\u00a0b${at}`, `\u00e9${at}`, 'a@s\u00e4mple.example', null, [`a${at}`]],
    // Another way to write one mailbox, or what the head of a mail could read as another.
    ...['b@x.example.', 'b@x.example..', '<b@x.example>', 'b@x.example>', 'a,b@x.example'],
    ...['b@x.example,c', 'b@x.example;c', 'b@x.example?bcc=z', '"b"@x.example', "b'c@x.example"],
    ...['(b)@x.example', '[b]@x.example', 'b\\c@x.example', 'b:c@x.example', 'b@[127.0.0.1]'],
    ...['b@127.0.0.1', 'b@x.123', '.b@x.example', 'b.@x.example', 'a..b@x.example', 'b@x..example'],
    ...['b@-x.example', 'b@x-.example', 'b@x_y.example', 'b\n@x.example', '\u212a@x.example'],
    ...[`${'a'.repeat(65)}${at}`, `b@${'b'.repeat(64)}.example`, `b@x.${'e'.repeat(64)}`],
  ]) {
    await invalid(invite, { email_address: address });
  }
  const named = { email_address: `a${at}` };
  for (const input of [
    {},
    { ...named, user_role: null },
    { ...named, user_role: 'Coder' },
    { ...named, user_role: '' },
    { ...named, role: 'coder' },
    { ...named, firm: other.firm },
    { ...named, invited_by: other.user.account },
    { ...named, expires_at: '2099-01-01T00:00:00Z' },
  ]) {
    await invalid(invite, input);
  }
  for (const operation of [inviteAgain, revoke]) {
    for (const input of [{}, { invitation: 'none' }, { invitation: randomUUID(), ...named }]) {
      await invalid(operation, input);
    }
  }
  assert.deepEqual([invitationsOf(by.firm), eventsBy(by)], [[], []]);
  // As many as the database takes, and what stands in both.
  for (const address of [longest, `First.Last+a%_-1${at}`, 'b@XN--sample-9ua.a-b.3x', `7${at}`]) {
    invited(await ask(invite, by, { email_address: address }));
  }
});

test('invitation operations: a change that is sent again is answered as it was, and its event says so [FR-P1-003, ADR-040]', async (t) => {
  const { ask } = await running(t);
  const by = administratorOf();
  const input = { email_address: 'a@sample.example' };
  const keys = [randomUUID(), randomUUID(), randomUUID()];
  const invitation = invited(await ask(invite, by, input, keys[0]));
  const again: Answered = {
    status: 200,
    said: { answer: 'ok', replayed: true, made: { invitation } },
  };
  assert.deepEqual(await ask(invite, by, input, keys[0]), again);
  invited(await ask(inviteAgain, by, { invitation }, keys[1]));
  assert.deepEqual(await ask(inviteAgain, by, { invitation }, keys[1]), again);
  invited(await ask(revoke, by, { invitation }, keys[2]));
  assert.deepEqual(await ask(revoke, by, { invitation }, keys[2]), again);
  // The first key again makes no other.
  assert.deepEqual(await ask(invite, by, input, keys[0]), again);
  assert.deepEqual(invitationsOf(by.firm), [
    `${invitation} a@sample.example none revoked 3 ${by.account} unsent`,
  ]);
  assert.deepEqual(
    eventsBy(by).filter((line) => line.includes('replay')),
    [
      'invitation.made done {"replay": true}',
      `invitation.sent_again done invitation ${invitation} {"replay": true}`,
      `invitation.revoked done invitation ${invitation} {"replay": true}`,
      'invitation.made done {"replay": true}',
    ],
  );
});

test('invitation operations: a firm that is being set up invites, and one that may not run them says so [FR-P1-006, ST-P2-007]', async (t) => {
  const { ask } = await running(t);
  const by = administratorOf();
  for (const [state, answer] of [
    ['setup', 'ok'],
    ['suspended_contract', 'ok'],
    ['suspended_security', 'firm_state'],
    ['leaving', 'firm_state'],
  ] as const) {
    sql(`UPDATE identity.firm SET state = '${state}' WHERE id = '${by.firm}'`);
    const { said } = await ask(invite, by, { email_address: `${state}@sample.example` });
    assert.equal(said.answer, answer, state);
  }
});
