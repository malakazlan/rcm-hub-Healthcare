import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { recipientsKnown } from './release-rows.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  kinds as scopeKinds,
  migrationsSql,
  openerSql,
  opens,
  origins,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const owner = 'rcm_owner_notice';
const notPermitted = '42501';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB, pA, pB] = [uuid('0a'), uuid('0b'), uuid('a1'), uuid('b1')];
const one = (tail: string): { id: string; tail: string } => ({ id: uuid(tail), tail });
/** Of the first firm: three administrators, one in each other state, a reviewer and users. */
const [admin, admin2, both] = [one('c1'), one('c2'), one('c3')];
const [suspended, disabled, frozen, deactivated] = [one('c4'), one('c5'), one('c6'), one('c7')];
const [reviewer, user, gone, client] = [one('c8'), one('c9'), one('ca'), one('cb')];
/** Was an administrator, and is none now. */
const former = one('cc');
const [adminB, reviewerB] = [one('d1'), one('d2')];

let database: string;
const sql = (text: string): string => server.sql(database, text);
before(() => {
  database = server.createDatabase();
  sql(renderBootstrap(owners, logins));
  sql(migrationsSql);
  sql(openerSql);
  const account = ({ id }: { id: string }, state = 'active', kind = 'firm_user', firm = firmA) =>
    `('${id}', '${firm}', '${kind}', '${state}')`;
  const grant = ({ id }: { id: string }, role: string, state = 'in_force', firm = firmA): string =>
    `('${firm}', '${id}', 'firm_user', '${role}', 'firm', '${state}', ${state === 'ended' ? 'now()' : 'NULL'})`;
  const [fa, cr] = ['firm_administrator', 'compliance_reviewer'];
  sql(
    `GRANT EXECUTE ON FUNCTION platform.scope_open_for_test TO rcm_job_normal;
     INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state) VALUES
       ('${pA}', '${firmA}', 'active'), ('${pB}', '${firmB}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ${[
       ...[admin, admin2, both, reviewer, user, former].map((whom) => account(whom)),
       account(suspended, 'suspended'),
       account(disabled, 'disabled'),
       account(frozen, 'frozen'),
       account(deactivated, 'deactivated'),
       account(gone, 'deactivated'),
       account(client, 'active', 'client_user'),
       ...[adminB, reviewerB].map((whom) => account(whom, 'active', 'firm_user', firmB)),
     ].join(', ')};
     INSERT INTO identity.role_key (code, side) VALUES ('${fa}', 'firm'), ('${cr}', 'firm'), ('biller', 'firm');
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state, ended_at) VALUES ${[
       ...[admin, admin2, both, suspended, disabled, frozen, deactivated].map((whom) =>
         grant(whom, fa),
       ),
       grant(former, fa, 'ended'),
       grant(user, 'biller'),
       ...[reviewer, both].map((whom) => grant(whom, cr)),
       grant(adminB, fa, 'in_force', firmB),
       grant(reviewerB, cr, 'in_force', firmB),
     ].join(', ')};
     INSERT INTO notice.kind_recipient (kind_code, rule_no, recipient, release, state) VALUES
       ('NT-02', 1, 'user', 'a1b2c3d', 'in_force'),
       ('NT-04', 1, 'other_firm_administrators', 'a1b2c3d', 'in_force'),
       ('NT-09', 1, 'user', 'a1b2c3d', 'in_force'),
       ('NT-09', 1, 'other_firm_administrators', 'a1b2c3d', 'in_force'),
       ('NT-90', 1, 'firm_administrators', 'a1b2c3d', 'in_force'),
       ('NT-91', 2, 'firm_administrators', 'a1b2c3d', 'in_force'),
       ('NT-91', 1, 'compliance_reviewers', 'a1b2c3d', 'in_force'),
       ('NT-92', 1, 'compliance_reviewers', 'a1b2c3d', 'withdrawn'),
       ('NT-93', 1, 'compliance_reviewers', 'a1b2c3d', 'in_force'),
       ('NT-93', 1, 'firm_administrators', 'a1b2c3d', 'withdrawn');`,
  );
});
beforeEach(() => {
  sql('DELETE FROM notice.delivery; DELETE FROM notice.notification');
});

const ofAdmin: Stated = { firm: firmA, account: admin.id };
const ofAdminB: Stated = { firm: firmB, account: adminB.id };
const ofJob: Stated = { firm: firmA, account: admin.id, kind: 'job', purpose: 'file.check' };

interface Asked {
  kind: string | null;
  practice: string | null;
  type: string | null;
  subject: string | null;
  count: number | null;
  date: string | null;
  key: string | null;
}
const act: Asked = {
  ...{ kind: 'NT-09', practice: null, type: 'account', subject: user.id },
  ...{ count: 1, date: '2027-03-09', key: 'one' },
};
const callText = 'SELECT platform.notice_raise($1, $2, $3, $4, $5, $6, $7) AS id';
const valuesOf = (asked: Partial<Asked>): unknown[] => {
  const { kind, practice, type, subject, count, date, key } = { ...act, ...asked };
  return [kind, practice, type, subject, count, date, key];
};

const asSuperuser = <T>(work: (db: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (db: Client) => Promise<T>, login = 'rcm_application'): Promise<T> =>
  connected(server.url(database, login), work);

/** One call in a transaction of its own under the scope: the notice, or why there is none. */
async function called(
  login: Client,
  asked: Partial<Asked> = {},
  stated: Stated | null = ofAdmin,
): Promise<string> {
  await login.query('BEGIN');
  try {
    if (stated !== null) await login.query(opens(stated));
    const { rows } = await login.query<{ id: string }>(callText, valuesOf(asked));
    await login.query('COMMIT');
    return rows[0]?.id ?? 'nothing';
  } catch (error) {
    await login.query('ROLLBACK');
    const { code, constraint } = error as DatabaseError;
    return [code, constraint].filter((word) => word !== undefined).join(' ');
  }
}
const isId = /^[0-9a-f-]{36}$/;
async function raised(login: Client, asked?: Partial<Asked>, stated?: Stated): Promise<string> {
  const id = await called(login, asked, stated);
  assert.match(id, isId);
  return id;
}

const lines = (text: string): string[] => sql(text).split('\n').filter(Boolean);
/** Who is told by a notice: the end of each account's identifier and the rule that named it. */
const told = (id: string): string[] =>
  lines(
    `SELECT right(account_id::text, 2) || ' ' || rule_no FROM notice.delivery
      WHERE notification_id = '${id}' ORDER BY account_id`,
  );
const by = (rule: number, ...whom: { tail: string }[]): string[] =>
  whom.map(({ tail }) => `${tail} ${String(rule)}`).sort();
const count = (): string =>
  sql(
    'SELECT (SELECT count(*) FROM notice.notification) || $$ $$ || (SELECT count(*) FROM notice.delivery)',
  );
/** Every administrator of the first firm who is told: in any state but deactivated. */
const administrators = [admin, admin2, both, suspended, disabled, frozen];

test('notice_raise: the notice is kept as it was raised, with one delivery in the application for each reader [FR-P5-005, FR-P5-022, LD-224]', async () => {
  const id = await asPeople((login) => raised(login, { practice: pA, count: 3 }));
  assert.deepEqual(
    lines(
      `SELECT concat_ws('|', id, firm_id, practice_id, kind_code, subject_type, subject_id, event_count,
                event_date, source_key, state, version, raised_at BETWEEN now() - interval '1 minute' AND now())
         FROM notice.notification`,
    ),
    [`${id}|${firmA}|${pA}|NT-09|account|${user.id}|3|2027-03-09|one|raised|1|t`],
  );
  assert.deepEqual(told(id), by(1, admin2, both, suspended, disabled, frozen, user));
  assert.deepEqual(
    lines(
      `SELECT DISTINCT concat_ws('|', firm_id, channel, state, version, opened_at IS NULL,
                queued_at BETWEEN now() - interval '1 minute' AND now()) FROM notice.delivery`,
    ),
    [`${firmA}|in_app|listed|1|t|t`],
  );
});

test('notice_raise: the administrators are those of the firm in any state but deactivated, and never one who was [FR-P5-022, FR-P5-006, FR-P2-001]', async () => {
  await asPeople(async (login) => {
    const all = await raised(login, { kind: 'NT-90' });
    assert.deepEqual(told(all), by(1, ...administrators));
    const others = await raised(login, { kind: 'NT-04' });
    assert.deepEqual(told(others), by(1, ...administrators.slice(1)));
    // The second firm is told of its own by the same call.
    const ofB = await raised(login, { kind: 'NT-90', subject: adminB.id }, ofAdminB);
    assert.deepEqual(told(ofB), by(1, adminB));
  });
});

test('notice_raise: a grant that ends is no reader any more, and a role that is given is one [FR-P5-006, FR-P2-001]', async () => {
  const end = (state: string): string =>
    sql(
      `UPDATE identity.role_grant SET state = '${state}', ended_at = ${state === 'ended' ? 'now()' : 'NULL'}
        WHERE account_id = '${admin2.id}'`,
    );
  await asPeople(async (login) => {
    end('ended');
    try {
      const id = await raised(login, { kind: 'NT-90' });
      assert.deepEqual(told(id), by(1, ...administrators.filter((whom) => whom !== admin2)));
    } finally {
      end('in_force');
    }
    const id = await raised(login, { kind: 'NT-90', key: 'two' });
    assert.deepEqual(told(id), by(1, ...administrators));
  });
});

test('notice_raise: whoever two rules name has one delivery, of the first of them [FR-P5-005, LD-224]', async () => {
  await asPeople(async (login) => {
    // The user of the act is an administrator too.
    const same = await raised(login, { subject: both.id });
    assert.deepEqual(told(same), by(1, admin2, both, suspended, disabled, frozen));
    // A reviewer and an administrator at once.
    const id = await raised(login, { kind: 'NT-91' });
    assert.deepEqual(
      told(id),
      [
        ...by(1, reviewer, both),
        ...by(2, ...administrators.filter((whom) => whom !== both)),
      ].sort(),
    );
  });
});

test('notice_raise: the user of the act is told in any state but deactivated, whichever kind of account [FR-P5-006, FR-P5-022]', async () => {
  await asPeople(async (login) => {
    for (const [whom, readers] of [
      [user, by(1, user)],
      [suspended, by(1, suspended)],
      [client, by(1, client)],
      // The row stands, and nobody is told: of nobody, and of an account that is of another firm.
      [gone, []],
      [adminB, []],
      [one('ff'), []],
    ] as const) {
      const id = await raised(login, { kind: 'NT-02', subject: whom.id, key: whom.tail });
      assert.deepEqual(told(id), readers, whom.tail);
    }
    assert.equal(count(), '6 3');
  });
  // Deactivated by the act itself, before its notice.
  await asSuperuser(async (db) => {
    await inTransaction(db, async () => {
      await db.query(opens(ofAdmin));
      await db.query(`UPDATE identity.account SET state = 'deactivated' WHERE id = '${user.id}'`);
      await db.query(callText, valuesOf({ kind: 'NT-02', key: 'after' }));
      const { rowCount } = await db.query(
        `SELECT FROM notice.delivery AS d JOIN notice.notification AS n ON n.id = d.notification_id
          WHERE n.source_key = 'after'`,
      );
      assert.equal(rowCount, 0);
    });
  });
});

test('notice_raise: with nobody to tell the notice is kept all the same [ST-P5-02]', async () => {
  await asPeople(async (login) => {
    const id = await raised(login, { kind: 'NT-04', subject: reviewerB.id }, ofAdminB);
    assert.deepEqual(told(id), []);
    assert.equal(count(), '1 0');
  });
});

test('notice_raise: the same event raises one notice, another event another [ST-P5-04]', async () => {
  await asPeople(async (login) => {
    const first = await raised(login);
    // Whatever else is said with the same key: the first stands as it was written.
    const again = await raised(login, { subject: both.id, count: 2 });
    assert.equal(again, first);
    assert.equal(count(), '1 6');
    // Of another kind the same event is another notice, and so is the key in another firm.
    const ofTheOther = await raised(login, { kind: 'NT-04' });
    // Raised again, each kind is answered with its own notice.
    assert.equal(await raised(login), first);
    assert.equal(await raised(login, { kind: 'NT-04' }), ofTheOther);
    const others = [
      await raised(login, { key: 'two' }),
      ofTheOther,
      await raised(login, { subject: reviewerB.id }, ofAdminB),
    ];
    assert.equal(new Set([first, ...others]).size, 4);
    assert.equal(count().split(' ')[0], '4');
  });
  // Twice in one transaction too.
  await asPeople(async (login) => {
    await inTransaction(login, async () => {
      await login.query(opens(ofAdmin));
      const ids = [];
      for (let turn = 0; turn < 2; turn += 1) {
        const { rows } = await login.query<{ id: string }>(callText, valuesOf({ key: 'three' }));
        ids.push(rows[0]?.id);
      }
      assert.equal(ids[0], ids[1]);
    });
  });
});

test('notice_raise: two calls at once for one event raise one notice, and for two events two, 20 times [ST-P5-04, ADR-055]', async () => {
  await asPeople((left) =>
    asPeople(async (right) => {
      // The login ends a wait for a lock after 300 ms, which a slow machine can take to a commit.
      for (const login of [left, right]) await login.query("SET lock_timeout = '10s'");
      for (let round = 0; round < 20; round += 1) {
        const key = `round ${String(round)}`;
        const [one, two] = await Promise.all([left, right].map((login) => raised(login, { key })));
        assert.equal(one, two);
        assert.equal(told(one ?? '').length, 6);
        const apart = await Promise.all([
          raised(left, { key: `${key} left` }),
          raised(right, { key: `${key} right` }, { ...ofAdmin, account: admin2.id }),
        ]);
        assert.notEqual(apart[0], apart[1]);
      }
      assert.equal(count(), `60 ${String(60 * 6)}`);
    }),
  );
});

test('notice_raise: a scope of a person of the staff or of a job raises, and nothing else does [SR-P2-010, ADR-002, LD-224]', async () => {
  await asPeople(async (login) => {
    assert.equal(await called(login, {}, null), notPermitted);
    for (const kind of scopeKinds) {
      for (const origin of origins) {
        const key = `${kind} ${origin}`;
        const said = await called(login, { key }, { ...ofAdmin, kind, origin });
        const may = kind === 'job' || (kind === 'staff' && origin === 'person');
        if (may) assert.match(said, isId, key);
        else assert.equal(said, notPermitted, key);
      }
    }
    assert.equal(count().split(' ')[0], String(1 + origins.length));
  });
});

test('notice_raise: in the step of a job nobody is the one who did it, not even who started it [FR-P5-006, LD-224]', async () => {
  await asPeople(async (login) => {
    const id = await raised(login, { kind: 'NT-04' }, ofJob);
    assert.deepEqual(told(id), by(1, ...administrators));
  }, 'rcm_job_normal');
});

test('notice_raise: a kind without a rule in force is not ready, and one that was withdrawn is told by the others [FR-P5-021, LD-210, LD-224]', async () => {
  const notReady = '55000 notice_not_ready';
  await asPeople(async (login) => {
    for (const kind of ['NT-10', 'NT-92', 'NT-999', '', null]) {
      assert.equal(await called(login, { kind }), notReady, String(kind));
    }
    assert.equal(count(), '0 0');
    assert.deepEqual(told(await raised(login, { kind: 'NT-93' })), by(1, reviewer, both));
  });
});

test('notice_raise: what is wrong of the event is refused, and nothing is written [FR-P5-021, ST-P5-04, FR-P2-001]', async () => {
  await asPeople(async (login) => {
    for (const [asked, refusal] of [
      // Its rules tell the user of the act, and the act names none.
      [{ type: 'practice', subject: pA }, '22000 notice_user'],
      [{ type: null }, '22000 notice_user'],
      [{ subject: null }, '23502'],
      [{ kind: 'NT-04', type: null }, '23502'],
      [{ kind: 'NT-04', type: 'Not a type' }, '23514 notification_subject_type'],
      [{ practice: pB }, '23503 notification_practice'],
      [{ practice: uuid('ff') }, '23503 notification_practice'],
      [{ key: null }, '23502'],
      [{ key: '' }, '23514 notification_source_key'],
      [{ key: 'k'.repeat(121) }, '23514 notification_source_key'],
      [{ count: 0 }, '23514 notification_event_count'],
      [{ count: null }, '23502'],
    ] as [Partial<Asked>, string][]) {
      assert.equal(await called(login, asked), refusal, JSON.stringify(asked));
    }
    assert.equal(count(), '0 0');
    // A kind whose rules name no user takes any subject, and the longest key.
    await raised(login, { kind: 'NT-04', type: 'practice', subject: pA, key: 'k'.repeat(120) });
    await raised(login, { date: null });
  });
});

test('notice_raise: it is undone with the act that raised it [FR-P5-005]', async () => {
  await asPeople(async (login) => {
    await login.query('BEGIN');
    await login.query(opens(ofAdmin));
    await login.query(callText, valuesOf({}));
    await assert.rejects(login.query('SELECT 1 / 0'));
    await login.query('ROLLBACK');
  });
  assert.equal(count(), '0 0');
});

test('notice_raise: no caller names who is told, and only the application and the jobs call it [SR-P5-08, ADR-003, LD-224]', () => {
  assert.deepEqual(
    lines(
      `SELECT concat_ws('|', pg_get_function_arguments(p.oid), pg_get_function_result(p.oid), r.rolname, p.prosecdef,
                array_to_string(p.proconfig, ' '))
         FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.oid::regproc::text = 'platform.notice_raise'`,
    ),
    [
      'kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text|uuid|rcm_owner_notice|t|search_path=pg_catalog, pg_temp',
    ],
  );
  assert.deepEqual(
    lines(
      `SELECT rolname FROM pg_roles
        WHERE rolname LIKE 'rcm%' AND has_function_privilege(oid, 'platform.notice_raise(text,uuid,text,uuid,integer,date,text)', 'EXECUTE')
        ORDER BY 1`,
    ),
    ['rcm_application', 'rcm_job_bulk', 'rcm_job_interactive', 'rcm_job_normal', owner],
  );
});

test('notice tables: no role that logs in reads or writes them [ADR-003, SR-P5-08]', async () => {
  await asPeople((login) => raised(login));
  for (const { name } of logins.filter(({ actsAsOwners }) => !actsAsOwners)) {
    await asSuperuser((db) =>
      inTransaction(db, async () => {
        await db.query(opens(ofAdmin));
        await db.query(`SET LOCAL ROLE ${name}`);
        for (const table of ['notification', 'delivery', 'kind_recipient']) {
          for (const statement of [
            `SELECT FROM notice.${table}`,
            `UPDATE notice.${table} SET state = state`,
            `DELETE FROM notice.${table}`,
            `INSERT INTO notice.${table} DEFAULT VALUES`,
          ]) {
            assert.equal(await attempt(db, statement), notPermitted, `${name}: ${statement}`);
          }
        }
      }),
    );
  }
});

test('notice tables: under the scope of a firm the owner reads and writes no row of another, and nothing it was not given [FR-P2-001, ADR-002, ADR-003]', async () => {
  const [ofA, ofB] = await asPeople(async (login) => [
    await raised(login),
    await raised(login, { kind: 'NT-90', subject: adminB.id }, ofAdminB),
  ]);
  const notice = (firm: string): string =>
    `INSERT INTO notice.notification (firm_id, kind_code, subject_type, subject_id, event_count, source_key)
       VALUES ('${firm}', 'NT-04', 'account', '${user.id}', 1, 'by hand')`;
  const delivery = (firm: string, id: string | undefined, account: string): string =>
    `INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no)
       VALUES ('${firm}', '${String(id)}', '${account}', 1)`;
  await asSuperuser(async (db) => {
    for (const [stated, counts] of [
      [ofAdmin, [1, 6, 12, 11]],
      [ofAdminB, [1, 1, 2, 2]],
      [null, [0, 0, 0, 0]],
    ] as const) {
      await inTransaction(db, async () => {
        if (stated !== null) await db.query(opens(stated));
        await db.query(`SET LOCAL ROLE ${owner}`);
        const seen: (string | number)[] = [];
        for (const statement of [
          'SELECT * FROM notice.notification',
          'SELECT * FROM notice.delivery',
          'SELECT id, firm_id, kind, state FROM identity.account',
          'SELECT firm_id, account_id, role_code, state FROM identity.role_grant',
        ]) {
          seen.push(await attempt(db, statement));
        }
        assert.deepEqual(seen, counts, stated?.firm ?? 'no scope');
        for (const [firm, id, account] of [
          [firmA, ofA, admin.id],
          [firmB, ofB, reviewerB.id],
        ] as const) {
          const wanted = stated?.firm === firm ? 1 : notPermitted;
          assert.equal(await attempt(db, notice(firm)), wanted);
          assert.equal(await attempt(db, delivery(firm, id, account)), wanted);
        }
        for (const statement of [
          "UPDATE notice.notification SET state = 'closed'",
          'DELETE FROM notice.notification',
          "UPDATE notice.delivery SET state = 'opened', opened_at = now()",
          'DELETE FROM notice.delivery',
          'DELETE FROM notice.kind_recipient',
          `INSERT INTO notice.kind_recipient (kind_code, rule_no, recipient, release, state) VALUES ('NT-01', 1, 'user', 'a1b2c3d', 'in_force')`,
          "UPDATE notice.kind_recipient SET state = 'withdrawn'",
          'SELECT version FROM identity.account',
          'SELECT id FROM identity.role_grant',
          "UPDATE identity.role_grant SET state = 'ended'",
          'SELECT id FROM identity.practice',
          'SELECT id FROM identity.session',
          'SELECT id FROM audit.event',
        ]) {
          assert.equal(await attempt(db, statement), notPermitted, statement);
        }
      });
    }
  });
});

test('notice tables: a delivery is of a notice and an account of its own firm, and one for each [FR-P2-001, ST-P5-04]', async () => {
  const ids = await asPeople(async (login) => [
    await raised(login),
    await raised(login, { kind: 'NT-90', subject: adminB.id }, ofAdminB),
  ]);
  const said = (values: string): Promise<string | undefined> =>
    asSuperuser((db) =>
      db
        .query(
          `INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no, state, opened_at)
           VALUES ${values}`,
        )
        .then(
          () => 'taken',
          (error: unknown) => (error as DatabaseError).constraint,
        ),
    );
  const row = (id: string | undefined, account: string, rest = `1, 'listed', NULL`): string =>
    `('${firmA}', '${String(id)}', '${account}', ${rest})`;
  assert.equal(await said(row(ids[1], admin.id)), 'delivery_notification');
  assert.equal(await said(row(ids[0], adminB.id)), 'delivery_account');
  assert.equal(await said(row(ids[0], user.id, `2, 'listed', NULL`)), 'delivery_once');
  assert.equal(await said(row(ids[0], admin.id, `0, 'listed', NULL`)), 'delivery_rule_no');
  assert.equal(await said(row(ids[0], admin.id, `1, 'listed', now()`)), 'delivery_opened');
  assert.equal(await said(row(ids[0], admin.id, `1, 'opened', NULL`)), 'delivery_opened');
  assert.equal(await said(row(ids[0], admin.id, `1, 'opened', now()`)), 'taken');
});

test('notice_raise: without the wall of the tables the function itself keeps to the firm of the scope [FR-P2-001, ADR-002]', async () => {
  await asSuperuser(async (db) => {
    const { rows: walls } = await db.query<{ wall: string; stood: string }>(
      `SELECT format('ALTER POLICY %I ON %I.%I USING ', policyname, schemaname, tablename) AS wall, qual AS stood
         FROM pg_policies WHERE roles = '{${owner}}' AND qual IS NOT NULL`,
    );
    assert.equal(walls.length, 4);
    for (const { wall } of walls) await db.query(`${wall}(true)`);
    try {
      await asPeople(async (login) => {
        const id = await raised(login, { subject: adminB.id });
        assert.deepEqual(told(id), by(1, ...administrators.slice(1)));
        // The key of the other firm finds no notice of this one.
        const ofB = await raised(login, { subject: reviewerB.id }, ofAdminB);
        assert.notEqual(ofB, id);
        assert.equal(await raised(login, { subject: reviewerB.id }, ofAdminB), ofB);
        assert.deepEqual(told(ofB), by(1, reviewerB));
      });
    } finally {
      for (const { wall, stood } of walls) await db.query(`${wall}(${stood})`);
    }
  });
});

test('notice_raise: the recipients that the release may name are those that the database takes and tells [FR-P5-001, LD-224]', async () => {
  // Each with whom it tells of a call by the first administrator about the user, by hand.
  const wanted: Record<string, string[]> = {
    user: by(1, user),
    other_firm_administrators: by(1, ...administrators.slice(1)),
    firm_administrators: by(1, ...administrators),
    compliance_reviewers: by(1, reviewer, both),
  };
  assert.deepEqual([...recipientsKnown], Object.keys(wanted));
  const [definition = ''] = lines(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'kind_recipient_recipient'`,
  );
  assert.deepEqual(
    [...definition.matchAll(/'([a-z_]+)'::text/g)].map(([, code]) => code),
    Object.keys(wanted),
  );
  await asSuperuser(async (db) => {
    for (const [recipient, readers] of Object.entries(wanted)) {
      await inTransaction(db, async () => {
        await db.query(opens(ofAdmin));
        await db.query(
          `INSERT INTO notice.kind_recipient (kind_code, rule_no, recipient, release, state)
           VALUES ('NT-95', 1, $1, 'a1b2c3d', 'in_force')`,
          [recipient],
        );
        await db.query('SET LOCAL ROLE rcm_application');
        await db.query(callText, valuesOf({ kind: 'NT-95' }));
        await db.query('RESET ROLE');
        const { rows } = await db.query<{ line: string }>(
          `SELECT right(account_id::text, 2) || ' ' || rule_no AS line FROM notice.delivery ORDER BY account_id`,
        );
        assert.deepEqual(
          rows.map(({ line }) => line),
          readers,
          recipient,
        );
      });
    }
  });
});

test('notice_raise: a rule is in force once, and one that was withdrawn stays beside it [LD-224]', async () => {
  const add = (state: string): string =>
    `INSERT INTO notice.kind_recipient (kind_code, rule_no, recipient, release, state)
       VALUES ('NT-93', 1, 'compliance_reviewers', 'a1b2c3d', '${state}')`;
  await asSuperuser((db) =>
    inTransaction(db, async () => {
      assert.equal(await attempt(db, add('in_force')), '23505');
      assert.equal(await attempt(db, add('withdrawn')), 1);
      assert.equal(await attempt(db, add('withdrawn')), 1);
      assert.equal(await attempt(db, add('replaced')), '23514');
    }),
  );
});

test('notice_raise: 50 administrators among 1,000 users are told by one statement, and the scope is asked no more often [ST-P2-017, ADR-002]', async (t) => {
  const asks = (): Promise<Record<string, number>> =>
    asSuperuser(async (db) => {
      await db.query('BEGIN');
      await db.query("SET LOCAL track_functions = 'all'");
      await db.query(opens(ofAdmin));
      await db.query('SET LOCAL ROLE rcm_application');
      await db.query(callText, valuesOf({}));
      await db.query('RESET ROLE');
      const { rows } = await db.query<{ name: string; calls: number }>(
        `SELECT funcname AS name, calls::integer FROM pg_stat_xact_user_functions
          WHERE funcname LIKE 'scope\\_%' AND funcname NOT IN ('scope_write', 'scope_open_for_test') ORDER BY 1`,
      );
      await db.query('ROLLBACK');
      return Object.fromEntries(rows.map(({ name, calls }) => [name, calls]));
    });
  const few = await asks();
  assert.ok((few.scope_firm ?? 0) > 0);
  sql(
    `INSERT INTO identity.account (id, firm_id, kind, state)
       SELECT ('0193b000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid, '${firmA}', 'firm_user', 'active'
         FROM generate_series(1, 1000) n;
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       SELECT '${firmA}', id, 'firm_user',
              CASE WHEN right(id::text, 12)::bigint <= 45 THEN 'firm_administrator' ELSE 'biller' END, 'firm', 'in_force'
         FROM identity.account WHERE id::text LIKE '0193b%';
     ANALYZE identity.account, identity.role_grant;`,
  );
  try {
    assert.deepEqual(await asks(), few);
    const took: number[] = [];
    await asPeople(async (login) => {
      for (let round = 0; round < 200; round += 1) {
        await login.query('BEGIN');
        await login.query(opens(ofAdmin));
        const at = performance.now();
        await login.query(callText, valuesOf({}));
        took.push(performance.now() - at);
        await login.query('ROLLBACK');
      }
      const id = await raised(login);
      // Beside the five others of before, and the user.
      assert.equal(told(id).length, 45 + 5 + 1);
    });
    const median = took.sort((a, b) => a - b)[took.length / 2] ?? 0;
    t.diagnostic(`a raise with 50 other administrators: ${median.toFixed(2)} ms at the median`);
  } finally {
    sql(
      `DELETE FROM notice.delivery; DELETE FROM notice.notification;
       DELETE FROM identity.role_grant WHERE account_id::text LIKE '0193b%';
       DELETE FROM identity.account WHERE id::text LIKE '0193b%'`,
    );
  }
});
