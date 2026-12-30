import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows } from '@rcm/catalogue';
import { notices, recipientRules } from '@rcm/notices';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import { actions, actionsWith } from './actions.ts';
import { operations, operationsWith } from './operations.ts';
import { runServer } from './test-support/run-server.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
after(() => {
  server.stop();
});

const uuid = (tail: string): string => `0193c000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
const accounts = {
  /** Holds the right to end the sessions of the users of the firm. */
  admin: { id: uuid('c1'), firm: firmA },
  /** Holds no role. */
  worker: { id: uuid('c2'), firm: firmA },
  colleague: { id: uuid('c3'), firm: firmA },
  /** Holds the same right in the second firm. */
  adminB: { id: uuid('d1'), firm: firmB },
  /** The administrators of the first firm, beside the first, and one of the second. */
  second: { id: uuid('c4'), firm: firmA },
  third: { id: uuid('c5'), firm: firmA },
  otherB: { id: uuid('d2'), firm: firmB },
} as const;
type Person = keyof typeof accounts;
const nobody = uuid('ff');

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ${Object.values(accounts)
         .map(({ id, firm }) => `('${id}', '${firm}', 'firm_user', 'active')`)
         .join(', ')};
     INSERT INTO identity.permission_key (name, permission_group) VALUES ('user.session.end', 'administration');
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
     VALUES ('user.session.end', 'invented', 'administration', 'C3', 'role_only', 'firm', false, 'r1', 'in_force');
     INSERT INTO identity.role_key (code, side) VALUES ('session_ender', 'firm'), ('firm_administrator', 'firm');
     INSERT INTO identity.role (code, name, version, release, state)
     VALUES ('session_ender', 'session ender', 1, 'r1', 'in_force');
     INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, 'firm', false FROM identity.role r, identity.permission p;
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     VALUES ('${firmA}', '${accounts.admin.id}', 'firm_user', 'session_ender', 'firm', 'in_force'),
            ('${firmB}', '${accounts.adminB.id}', 'firm_user', 'session_ender', 'firm', 'in_force'),
            ${[accounts.admin, accounts.second, accounts.third, accounts.adminB, accounts.otherB]
              .map(
                ({ id, firm }) =>
                  `('${firm}', '${id}', 'firm_user', 'firm_administrator', 'firm', 'in_force')`,
              )
              .join(', ')};`,
  );
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  await bringRows(server, name, { ...rows(registry), recipients: recipientRules(notices) });
  // Requests at once wait for each other here, however long a slow machine takes to a commit: the
  // login ends a wait for a lock after 300 ms. Before the pooler connects.
  server.sql(name, `ALTER ROLE rcm_application IN DATABASE ${name} SET lock_timeout = '10s'`);
  pooler = await productPooler(server);
});

interface Session {
  id: string;
  token: string;
}
/** A session as sign-in will open one, with a token of its own that is made here. */
function signedIn(who: Person, idle = '0 seconds'): Session {
  const token = randomBytes(32).toString('base64url');
  const { id: account, firm } = accounts[who];
  const id = server.sql(
    name,
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firm}', '${account}', decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
             clock_timestamp() - interval '1 hour', clock_timestamp() - interval '${idle}',
             clock_timestamp() - interval '1 hour', 'active')
     RETURNING id`,
  );
  return { id: id.split('\n')[0] ?? '', token };
}

interface Answered {
  status: number;
  said: Record<string, unknown>;
}
type Ask = (operation: string, by: Session, input?: unknown, key?: string) => Promise<Answered>;

/** The server of the product as a process, and how it is asked. */
async function running(t: TestContext): Promise<{ address: string; ask: Ask }> {
  const { address } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(name, 'rcm_application'),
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
    return { status: response.status, said: (await response.json()) as Record<string, unknown> };
  };
  return { address, ask };
}

const done = (output: unknown): Answered => ({ status: 200, said: { answer: 'ok', output } });
const signedOut: Answered = {
  status: 401,
  said: { answer: 'signed_out', words: 'You are not signed in.' },
};
const notFound: Answered = {
  status: 404,
  said: { answer: 'not_found', words: 'This was not found.' },
};
const refused: Answered = {
  status: 403,
  said: { answer: 'refused', words: 'You cannot do this.' },
};
const list = 'session.list_own';

const standing = ({ id }: Session): string =>
  server.sql(
    name,
    `SELECT concat_ws(' ', state, end_cause) FROM identity.session WHERE id = '${id}'`,
  );
/** Every event of an acting session: its action, outcome, subject and further values. */
const eventsBy = ({ id }: Session): string[] => {
  const said = server.sql(
    name,
    `SELECT string_agg(concat_ws(' ', e.action, e.outcome, e.record_type, r.subject_id, e.detail::text), E'\\n' ORDER BY e.id)
       FROM audit.event e
       LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
      WHERE e.session_id = '${id}'`,
  );
  return said === '' ? [] : said.split('\n');
};
const countOfEvents = (): number => Number(server.sql(name, 'SELECT count(*) FROM audit.event'));

test('session operations: the four are declared, with files and without, and each as its rule says [FR-P1-023, FR-P1-024, FR-P1-151, ADR-006]', () => {
  const registry = catalogue(operationsWith(null), actionsWith(false));
  assert.ok(registry.ok);
  const told = [list, 'session.sign_out', 'session.end_own', 'user.sessions.end'].map((one) => {
    const { kind, permission, audit, activity, runsIn, callers } = registry.find(one) ?? {};
    return {
      one,
      kind,
      permission,
      audit,
      activity,
      runsIn,
      callers,
    };
  });
  const own = { none: 'own_session' };
  const callers = ['session'];
  const open = ['setup', 'active', 'suspended_contract', 'suspended_security', 'leaving'];
  assert.deepEqual(told, [
    {
      one: list,
      kind: 'read',
      permission: own,
      audit: { none: 'own_session_read' },
      activity: true,
      runsIn: open,
      callers,
    },
    {
      one: 'session.sign_out',
      kind: 'change',
      permission: own,
      audit: { action: 'session.signed_out' },
      activity: false,
      runsIn: open,
      callers,
    },
    {
      one: 'session.end_own',
      kind: 'change',
      permission: own,
      audit: { action: 'session.ended_by_self' },
      activity: false,
      runsIn: open,
      callers,
    },
    {
      one: 'user.sessions.end',
      kind: 'change',
      permission: 'user.session.end',
      audit: { action: 'user.sessions.ended' },
      activity: true,
      runsIn: ['setup', 'active', 'suspended_contract'],
      callers,
    },
  ]);
});

test('session.list_own: a person gets their own active sessions, and no event is written [FR-P1-023]', async (t) => {
  const { ask } = await running(t);
  const [here, there] = [signedIn('worker'), signedIn('worker', '5 minutes')];
  signedIn('colleague');
  signedIn('worker', '20 minutes');
  server.sql(
    name,
    `UPDATE identity.session SET sign_in_method = 'passkey', device_type = 'desktop', approximate_location = 'Ohio'
      WHERE id = '${here.id}'`,
  );
  const before = countOfEvents();
  const { status, said } = await ask(list, here);
  assert.equal(status, 200);
  const { sessions } = (said as { output: { sessions: Record<string, unknown>[] } }).output;
  const times = JSON.parse(
    server.sql(
      name,
      `SELECT json_agg(json_build_array(floor(extract(epoch FROM started_at) * 1000),
                floor(extract(epoch FROM last_activity_at) * 1000),
                floor(extract(epoch FROM last_authenticated_at) * 1000)) ORDER BY last_activity_at DESC)
         FROM identity.session WHERE id IN ('${here.id}', '${there.id}')`,
    ),
  ) as number[][];
  assert.deepEqual(
    sessions.map(({ started_at, last_activity_at, last_authenticated_at, ...rest }, at) => {
      const held = [started_at, last_activity_at, last_authenticated_at] as string[];
      assert.deepEqual(
        held.map((one) => Date.parse(one)),
        times[at],
      );
      return rest;
    }),
    [
      {
        id: here.id,
        sign_in_method: 'passkey',
        device_type: 'desktop',
        approximate_location: 'Ohio',
        of_this_request: true,
      },
      {
        id: there.id,
        sign_in_method: null,
        device_type: null,
        approximate_location: null,
        of_this_request: false,
      },
    ],
  );
  // Asked by the other one, that one is marked.
  const other = (await ask(list, there)).said as unknown as typeof said & {
    output: { sessions: { id: string; of_this_request: boolean }[] };
  };
  assert.deepEqual(
    other.output.sessions.map(({ id, of_this_request: marked }) => [id, marked]),
    [
      [here.id, false],
      [there.id, true],
    ],
  );
  assert.equal(countOfEvents(), before);
  assert.deepEqual(
    await ask(list, { id: '', token: randomBytes(32).toString('base64url') }),
    signedOut,
  );
});

test('session.sign_out: the token opens nothing at the next request, within a second, and one event is left [FR-P1-024, NF-P1-03]', async (t) => {
  const { ask } = await running(t);
  const [here, other] = [signedIn('worker'), signedIn('worker')];
  assert.deepEqual(await ask('session.sign_out', here, { session: other.id }), {
    status: 400,
    said: {
      answer: 'invalid_input',
      words: 'Something that was sent is not in the right form.',
      fields: [],
    },
  });
  assert.deepEqual(await ask('session.sign_out', here), done({ outcome: 'ended' }));
  // One request, and the only time that is measured here.
  const at = performance.now();
  const next = await ask(list, here);
  const took = performance.now() - at;
  assert.deepEqual(next, signedOut);
  assert.ok(took < 1000, `${String(took)} ms`);
  assert.deepEqual(await ask('session.sign_out', here), signedOut);
  assert.equal(standing(here), 'ended signed_out');
  assert.deepEqual(eventsBy(here), [
    `session.signed_out done session ${here.id} {"outcome": "ended"}`,
  ]);
  assert.equal(standing(other), 'active');
  assert.equal((await ask(list, other)).status, 200);
});

test('session.end_own: a person ends another of their sessions, or the one they are in [FR-P1-023]', async (t) => {
  const { ask } = await running(t);
  const [here, there] = [signedIn('worker'), signedIn('worker')];
  const late = signedIn('worker', '20 minutes');
  const key = randomUUID();
  assert.deepEqual(
    await ask('session.end_own', here, { session: there.id }, key),
    done({ outcome: 'ended' }),
  );
  assert.deepEqual(await ask(list, there), signedOut);
  assert.equal(standing(there), 'ended ended_by_self');
  // Sent again with its key it ends nothing and says what it was; with another it has ended.
  assert.deepEqual(await ask('session.end_own', here, { session: there.id }, key), {
    status: 200,
    said: { answer: 'ok', replayed: true, made: { session: there.id } },
  });
  assert.deepEqual(
    await ask('session.end_own', here, { session: there.id }),
    done({ outcome: 'already' }),
  );
  assert.deepEqual(
    await ask('session.end_own', here, { session: late.id }),
    done({ outcome: 'already' }),
  );
  assert.equal(standing(late), 'ended idle_limit');
  // The one of the request is a sign-out.
  assert.deepEqual(
    await ask('session.end_own', here, { session: here.id }),
    done({ outcome: 'ended' }),
  );
  assert.deepEqual(await ask(list, here), signedOut);
  assert.equal(standing(here), 'ended signed_out');
  assert.deepEqual(eventsBy(here), [
    `session.ended_by_self done session ${there.id} {"outcome": "ended"}`,
    'session.ended_by_self done {"replay": true}',
    `session.ended_by_self done session ${there.id} {"outcome": "already"}`,
    `session.ended_by_self done session ${late.id} {"outcome": "already"}`,
    `session.ended_by_self done session ${here.id} {"outcome": "ended"}`,
  ]);
});

test('session.end_own: an id in capitals is the same session, so that of the request is a sign-out [FR-P1-024]', async (t) => {
  const { ask } = await running(t);
  const [here, there] = [signedIn('worker'), signedIn('worker')];
  const shouted = (id: string): { session: string } => ({ session: id.toUpperCase() });
  assert.notEqual(shouted(here.id).session, here.id);
  assert.deepEqual(
    await ask('session.end_own', here, shouted(there.id)),
    done({ outcome: 'ended' }),
  );
  assert.equal(standing(there), 'ended ended_by_self');
  assert.deepEqual(
    await ask('session.end_own', here, shouted(here.id)),
    done({ outcome: 'ended' }),
  );
  assert.equal(standing(here), 'ended signed_out');
});

test('session.end_own: a session of another person, of another firm and of nobody are not found, and stay [FR-P1-023, FR-P2-001]', async (t) => {
  const { ask } = await running(t);
  const here = signedIn('admin');
  const [theirs, abroad] = [signedIn('colleague'), signedIn('adminB')];
  for (const which of [theirs.id, abroad.id, nobody]) {
    assert.deepEqual(await ask('session.end_own', here, { session: which }), notFound);
  }
  assert.deepEqual([theirs, abroad].map(standing), ['active', 'active']);
  assert.deepEqual(eventsBy(here), Array(3).fill('session.ended_by_self refused'));
});

test('user.sessions.end: every session of the user ends, and nobody else’s [FR-P1-151]', async (t) => {
  const { ask } = await running(t);
  const here = signedIn('admin');
  server.sql(
    name,
    `UPDATE identity.session SET state = 'ended', ended_at = clock_timestamp(), end_cause = 'signed_out'
      WHERE account_id = '${accounts.colleague.id}' AND state = 'active'`,
  );
  const theirs = [signedIn('colleague'), signedIn('colleague'), signedIn('colleague')];
  const [worker, abroad] = [signedIn('worker'), signedIn('adminB')];
  const { id: account } = accounts.colleague;
  assert.deepEqual(
    await ask('user.sessions.end', here, { user_account: account }),
    done({ ended: 3 }),
  );
  for (const one of theirs) assert.deepEqual(await ask(list, one), signedOut);
  assert.deepEqual(theirs.map(standing), Array(3).fill('ended ended_by_administrator'));
  assert.deepEqual([here, worker, abroad].map(standing), ['active', 'active', 'active']);

  // A user of the firm who has none left is a user all the same.
  assert.deepEqual(
    await ask('user.sessions.end', here, { user_account: account }),
    done({ ended: 0 }),
  );
  assert.deepEqual(eventsBy(here), [
    `user.sessions.ended done account ${account} {"count": 3}`,
    `user.sessions.ended done account ${account} {"count": 0}`,
  ]);
});

test('user.sessions.end: the user and the other administrators are told when a session was ended, and nobody otherwise [FR-P1-033, FR-P1-176, FR-P5-005, LD-224]', async (t) => {
  const { ask } = await running(t);
  const here = signedIn('admin');
  const { colleague, second, third, otherB } = accounts;
  signedIn('colleague');
  /** Every notice: its kind, whom it is about, of which event of this session, and its readers. */
  const told = (): string[] => {
    const said = server.sql(
      name,
      `SELECT string_agg(concat_ws(' ', n.kind_code, n.subject_type, n.subject_id, e.action,
                  (SELECT string_agg(right(d.account_id::text, 2), ',' ORDER BY d.account_id)
                     FROM notice.delivery AS d WHERE d.notification_id = n.id)), E'\\n' ORDER BY n.kind_code)
         FROM notice.notification AS n JOIN audit.event AS e ON e.id::text = n.source_key
        WHERE e.session_id = '${here.id}'`,
    );
    return said === '' ? [] : said.split('\n');
  };
  const end = (account: string, key?: string): Promise<Answered> =>
    ask('user.sessions.end', here, { user_account: account }, key);
  for (const other of [otherB.id, uuid('fe')]) assert.deepEqual(await end(other), notFound);
  assert.deepEqual(told(), []);

  const key = randomUUID();
  assert.equal((await end(colleague.id, key)).status, 200);
  const both = [
    `NT-02 account ${colleague.id} user.sessions.ended c3`,
    `NT-04 account ${colleague.id} user.sessions.ended c4,c5`,
  ];
  assert.deepEqual(told(), both);
  assert.deepEqual(
    [second.id, third.id].map((id) => id.slice(-2)),
    ['c4', 'c5'],
  );
  // Sent again, and with no session left to end, it tells nobody.
  assert.equal((await end(colleague.id, key)).said.replayed, true);
  assert.deepEqual(await end(colleague.id), done({ ended: 0 }));
  assert.deepEqual(told(), both);
});

test('user.sessions.end: a user of another firm and one of nobody are not found, and the trail names the two alike [FR-P1-151, FR-P2-001, FR-P3-040, LD-220]', async (t) => {
  const { ask } = await running(t);
  const [here, abroad] = [signedIn('admin'), signedIn('adminB')];
  /** What the trail of the firm that asks keeps of who is named: of which practice, and how it stands. */
  const named = (id: string): string =>
    server.sql(
      name,
      `SELECT string_agg(concat_ws(' ', coalesce(practice_id::text, 'none'), subject_type, state), ',')
         FROM audit.identity_record WHERE firm_id = '${firmA}' AND subject_id = '${id}'`,
    );
  for (const other of [accounts.adminB.id, nobody]) {
    assert.equal(named(other), '');
    assert.deepEqual(await ask('user.sessions.end', here, { user_account: other }), notFound);
    // Whether another firm has it, nothing says.
    assert.equal(named(other), 'none account current');
  }
  assert.equal(standing(abroad), 'active');
  assert.equal((await ask(list, abroad)).status, 200);
  assert.deepEqual(
    eventsBy(here),
    [accounts.adminB.id, nobody].map((id) => `user.sessions.ended refused account ${id}`),
  );
});

test('user.sessions.end: its target is the firm and the account that is asked for [FR-P3-003, LD-220]', () => {
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  const { id } = accounts.colleague;
  assert.deepEqual(registry.find('user.sessions.end')?.target({ user_account: id }), {
    firm: true,
    records: [{ type: 'account', id }],
  });
  for (const own of [list, 'session.sign_out', 'session.end_own']) {
    assert.deepEqual(registry.find(own)?.target({ session: id }), { firm: true }, own);
  }
});

test('user.sessions.end: one that fails and one that is sent again name the account, without a practice [FR-P1-151, FR-P3-040, LD-220]', async (t) => {
  const { ask } = await running(t);
  const [here, theirs] = [signedIn('admin'), signedIn('colleague')];
  const { id: account } = accounts.colleague;
  const key = randomUUID();
  server.sql(
    name,
    `CREATE FUNCTION public.stop_for_test() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'data_exception'; END $$;
     CREATE TRIGGER stop_for_test BEFORE UPDATE ON identity.session FOR EACH ROW
       WHEN (OLD.id = '${theirs.id}') EXECUTE FUNCTION public.stop_for_test();`,
  );
  try {
    const { status, said } = await ask('user.sessions.end', here, { user_account: account }, key);
    assert.deepEqual([status, said.answer], [500, 'failed']);
  } finally {
    server.sql(
      name,
      `DROP TRIGGER stop_for_test ON identity.session; DROP FUNCTION public.stop_for_test();`,
    );
  }
  assert.equal(standing(theirs), 'active');
  assert.deepEqual(
    await ask('user.sessions.end', here, { user_account: account }, key),
    done({ ended: 1 }),
  );
  assert.deepEqual(await ask('user.sessions.end', here, { user_account: account }, key), {
    status: 200,
    said: { answer: 'ok', replayed: true, made: { account } },
  });
  assert.deepEqual(eventsBy(here), [
    `user.sessions.ended failed account ${account}`,
    `user.sessions.ended done account ${account} {"count": 1}`,
    `user.sessions.ended done account ${account} {"replay": true}`,
  ]);
  assert.equal(
    server.sql(
      name,
      `SELECT count(*) FROM audit.event WHERE session_id = '${here.id}' AND practice_id IS NOT NULL`,
    ),
    '0',
  );
});

test('user.sessions.end: without the permission it is refused, nothing ends, and the event names the account [FR-P1-151, FR-P3-040, LD-220]', async (t) => {
  const { ask } = await running(t);
  const [here, theirs] = [signedIn('worker'), signedIn('colleague')];
  const asked = [accounts.colleague.id, accounts.worker.id];
  for (const account of asked) {
    assert.deepEqual(await ask('user.sessions.end', here, { user_account: account }), refused);
  }
  assert.deepEqual([here, theirs].map(standing), ['active', 'active']);
  assert.deepEqual(
    eventsBy(here),
    asked.map((account) => `user.sessions.ended refused account ${account}`),
  );
});

test('user.sessions.end: an administrator who ends their own sessions is answered, and signed out after it [FR-P1-151]', async (t) => {
  const { ask } = await running(t);
  const here = signedIn('adminB');
  const { id: account } = accounts.adminB;
  const { status, said } = await ask('user.sessions.end', here, { user_account: account });
  assert.deepEqual([status, said.answer], [200, 'ok']);
  assert.deepEqual(await ask(list, here), signedOut);
  assert.equal(standing(here), 'ended ended_by_administrator');
});

test('session end: of two requests that end one session at once, one ends it and each leaves its own event, 20 times [FR-P1-023, ADR-055]', async (t) => {
  const { ask } = await running(t);
  for (let round = 0; round < 20; round += 1) {
    const [one, two, both] = [signedIn('worker'), signedIn('worker'), signedIn('worker')];
    const answered = await Promise.all(
      [one, two].map((by) => ask('session.end_own', by, { session: both.id })),
    );
    const outcomes = answered.map(({ said }) => (said.output as { outcome: string }).outcome);
    assert.deepEqual(outcomes.toSorted(), ['already', 'ended'], String(round));
    for (const [at, by] of [one, two].entries()) {
      assert.deepEqual(eventsBy(by), [
        `session.ended_by_self done session ${both.id} {"outcome": "${String(outcomes[at])}"}`,
      ]);
    }
  }
});

test('user.sessions.end: a request of that user that is under way ends as it would have, and the next is signed out [FR-P1-151, FR-P1-142]', async (t) => {
  const { address, ask } = await running(t);
  const [here, theirs] = [signedIn('admin'), signedIn('colleague')];
  const underWay = fetch(`${address}/hold`, { headers: { authorization: theirs.token } });
  const deadline = Date.now() + 10_000;
  while (((await (await fetch(`${address}/begun`)).json()) as { begun: number }).begun === 0) {
    assert.ok(Date.now() < deadline, 'it did not begin');
  }
  const { status } = await ask('user.sessions.end', here, { user_account: accounts.colleague.id });
  assert.equal(status, 200, 'it waits for nobody');
  assert.equal(standing(theirs), 'ended ended_by_administrator');
  await fetch(`${address}/let-go`, { method: 'POST' });
  const ended = await underWay;
  assert.deepEqual([ended.status, await ended.json()], [200, { opened: true, value: 0 }]);
  assert.deepEqual(await ask(list, theirs), signedOut);
});
