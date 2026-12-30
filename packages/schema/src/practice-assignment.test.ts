import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  kinds,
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

const owner = 'rcm_owner_access';
const permission = 'practice.assign';
const notPermitted = '42501';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
/** Practices of the first firm, one in each state, and one of the second. */
const [p1, p2, archived, deleting, pB] = ['a1', 'a2', 'a3', 'a4', 'b1'].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
];
/** Users of the first firm: who assigns, and whoever is assigned. */
const [admin, user, other] = [uuid('c1'), uuid('c2'), uuid('c3')];
const [suspended, disabled, frozen, deactivated] = ['c4', 'c5', 'c6', 'c7'].map(uuid) as [
  string,
  string,
  string,
  string,
];
const [client, restoration] = [uuid('c8'), uuid('c9')];
const [adminB, userB] = [uuid('d1'), uuid('d2')];
const nobody = uuid('ff');

const everyPractice = 'practices_assign_all';
const functions = [
  'platform.practice_assign(uuid,uuid)',
  'platform.practice_unassign(uuid,uuid)',
  'platform.practices_assign_all(uuid)',
  'platform.practices_unassign_all(uuid)',
];

let database: string;
before(() => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  server.sql(database, migrationsSql);
  server.sql(database, openerSql);
  const account = (id: string, firm = firmA, kind = 'firm_user', state = 'active'): string =>
    `('${id}', '${firm}', '${kind}', '${state}')`;
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state) VALUES
       ('${p1}', '${firmA}', 'active'), ('${p2}', '${firmA}', 'setup'), ('${archived}', '${firmA}', 'archived'),
       ('${deleting}', '${firmA}', 'deleting'), ('${pB}', '${firmB}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ${[
         ...[admin, user, other].map((id) => account(id)),
         account(suspended, firmA, 'firm_user', 'suspended'),
         account(disabled, firmA, 'firm_user', 'disabled'),
         account(frozen, firmA, 'firm_user', 'frozen'),
         account(deactivated, firmA, 'firm_user', 'deactivated'),
         account(client, firmA, 'client_user'),
         account(restoration, firmA, 'restoration'),
         ...[adminB, userB].map((id) => account(id, firmB)),
       ].join(', ')};`,
  );
});
beforeEach(() => {
  server.sql(database, 'DELETE FROM identity.practice_assignment');
});

const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_application'), work);

const ofAdmin: Stated = { firm: firmA, account: admin, permissions: [permission] };
const ofAdminB: Stated = { firm: firmB, account: adminB, permissions: [permission] };

interface Written {
  assignment: string | null;
  changed: boolean;
}
type Said = Written | string;
/** Nothing of this firm by that name. */
const none: Written = { assignment: null, changed: false };

const callOf = (name: string, many: number): string =>
  `SELECT assignment, changed FROM platform.${name}(${many === 1 ? '$1' : '$1, $2'})`;

/** One call in a transaction of its own under the scope: what it said, or why it was refused. */
async function called(
  login: Client,
  name: string,
  values: (string | null)[],
  stated: Stated | null = ofAdmin,
): Promise<Said> {
  await login.query('BEGIN');
  try {
    if (stated !== null) await login.query(opens(stated));
    const { rows } = await login.query<Written>(callOf(name, values.length), values);
    await login.query('COMMIT');
    assert.equal(rows.length, 1);
    return rows[0] ?? 'nothing';
  } catch (error) {
    await login.query('ROLLBACK');
    const { code, constraint } = error as DatabaseError;
    return [code, constraint].filter((one) => one !== undefined).join(' ');
  }
}
const assign = (login: Client, account: string | null, practice: string | null, by?: Stated) =>
  called(login, 'practice_assign', [account, practice], by);
const unassign = (login: Client, account: string | null, practice: string | null, by?: Stated) =>
  called(login, 'practice_unassign', [account, practice], by);
const assignAll = (login: Client, account: string | null, by?: Stated) =>
  called(login, everyPractice, [account], by);
const unassignAll = (login: Client, account: string | null, by?: Stated) =>
  called(login, 'practices_unassign_all', [account], by);

/** The row that a call wrote. A call that wrote none fails the test. */
function wrote(said: Said): string {
  assert.ok(typeof said !== 'string' && said.changed, JSON.stringify(said));
  assert.ok(said.assignment);
  return said.assignment;
}

const nameOf = new Map([
  ...([p1, p2, archived, deleting, pB] as const).map((id, at): [string, string] => [
    id,
    ['P1', 'P2', 'archived', 'deleting', 'PB'][at] ?? '',
  ]),
]);
/** Every assignment, oldest first: whose, of what, how it stands, its version and who gave it. */
function standing(): string[] {
  const said = server.sql(
    database,
    `SELECT string_agg(concat_ws(' ', right(account_id::text, 2), coalesce(practice_id::text, 'all'), state,
              version, 'by', coalesce(right(given_by::text, 2), 'nobody')), E'\\n' ORDER BY given_at, id)
       FROM identity.practice_assignment`,
  );
  return said === ''
    ? []
    : said
        .split('\n')
        .map((line) =>
          line.replace(/[0-9a-f-]{36}/, (id) => nameOf.get(id) ?? 'a practice of another test'),
        );
}
const everything = (): string =>
  server.sql(
    database,
    `SELECT md5(concat((SELECT string_agg(a::text, ',' ORDER BY a.id) FROM identity.practice_assignment a),
                       (SELECT string_agg(a::text, ',' ORDER BY a.id) FROM identity.account a)))`,
  );

/** What the opener of the staff says that a user holds at their next request. */
async function opened(login: Client, account: string): Promise<string[] | 'every'> {
  const token = randomBytes(32).toString('base64url');
  server.sql(
    database,
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     SELECT firm_id, id, decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
            clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active'
       FROM identity.account WHERE id = '${account}'`,
  );
  return inTransaction(login, async () => {
    const { rows } = await login.query<{ every_practice: boolean; practices: string[] }>(
      'SELECT every_practice, practices FROM platform.scope_begin($1)',
      [token],
    );
    const [row] = rows;
    assert.ok(row);
    return row.every_practice ? 'every' : row.practices;
  });
}

test('practice assignment: a user is assigned to a named practice, and holds it at the next request [FR-P2-004, FR-P2-061]', async () => {
  await asPeople(async (login) => {
    assert.deepEqual(await opened(login, user), []);
    const id = wrote(await assign(login, user, p1));
    assert.deepEqual(standing(), ['c2 P1 in_force 1 by c1']);
    assert.equal(
      server.sql(
        database,
        `SELECT id, firm_id, account_kind, all_practices, ended_at IS NULL
           FROM identity.practice_assignment`,
      ),
      `${id}|${firmA}|firm_user|f|t`,
    );
    assert.deepEqual(await opened(login, user), [p1]);
    assert.deepEqual(await opened(login, other), []);
    wrote(await assign(login, user, p2));
    assert.deepEqual(await opened(login, user), [p1, p2]);
  });
});

test('practice assignment: every practice is a choice of its own, holds those made later, and leaves the named ones [FR-P2-004, FR-P2-062]', async () => {
  await asPeople(async (login) => {
    wrote(await assign(login, user, p1));
    wrote(await assign(login, other, p1));
    wrote(await assignAll(login, user));
    assert.deepEqual(standing(), [
      'c2 P1 in_force 1 by c1',
      'c3 P1 in_force 1 by c1',
      'c2 all in_force 1 by c1',
    ]);
    assert.equal(await opened(login, user), 'every');

    // The opener says every practice, and one that is made now is one of them.
    const later = uuid('a9');
    server.sql(
      database,
      `INSERT INTO identity.practice (id, firm_id, state) VALUES ('${later}', '${firmA}', 'active')`,
    );
    try {
      assert.equal(await opened(login, user), 'every');
      assert.deepEqual(await opened(login, other), [p1]);
    } finally {
      server.sql(database, `DELETE FROM identity.practice WHERE id = '${later}'`);
    }

    // Taken away, only that choice ends: the named practice is held as before.
    wrote(await unassignAll(login, user));
    assert.deepEqual(standing(), [
      'c2 P1 in_force 1 by c1',
      'c3 P1 in_force 1 by c1',
      'c2 all ended 2 by c1',
    ]);
    assert.deepEqual(await opened(login, user), [p1]);
  });
});

test('practice assignment: a named practice is taken away, and is not held at the next request [FR-P2-004, ST-P2-007]', async () => {
  await asPeople(async (login) => {
    const id = wrote(await assign(login, user, p1));
    wrote(await assign(login, user, p2));
    wrote(await assignAll(login, user));
    wrote(await assign(login, other, p1));
    assert.deepEqual(await unassign(login, user, p1), { assignment: id, changed: true });
    assert.deepEqual(standing(), [
      'c2 P1 ended 2 by c1',
      'c2 P2 in_force 1 by c1',
      'c2 all in_force 1 by c1',
      'c3 P1 in_force 1 by c1',
    ]);
    assert.equal(
      server.sql(
        database,
        `SELECT ended_at >= given_at AND ended_at <= clock_timestamp() FROM identity.practice_assignment WHERE id = '${id}'`,
      ),
      't',
    );
    wrote(await unassignAll(login, user));
    assert.deepEqual(await opened(login, user), [p2]);
    assert.deepEqual(await opened(login, other), [p1]);
  });
});

test('practice assignment: what stands is not written twice, and what does not stand is not taken away [FR-P2-004]', async () => {
  await asPeople(async (login) => {
    for (const [give, take] of [
      [(who: string) => assign(login, who, p1), (who: string) => unassign(login, who, p1)],
      [(who: string) => assignAll(login, who), (who: string) => unassignAll(login, who)],
    ] as const) {
      server.sql(database, 'DELETE FROM identity.practice_assignment');
      assert.deepEqual(await take(user), none, 'nothing was given');
      const first = wrote(await give(user));
      const before = everything();
      assert.deepEqual(await give(user), { assignment: first, changed: false });
      assert.equal(everything(), before);

      assert.equal(wrote(await take(user)), first);
      const ended = everything();
      assert.deepEqual(await take(user), none, 'it has ended');
      assert.equal(everything(), ended);

      // Given again it is a new row, and the one that ended is kept.
      const second = wrote(await give(user));
      assert.notEqual(second, first);
      assert.deepEqual(
        standing().map((line) => line.replace(/ (?:P1|all) /, ' ')),
        ['c2 ended 2 by c1', 'c2 in_force 1 by c1'],
      );
      assert.deepEqual(await give(user), { assignment: second, changed: false });
    }
  });
});

test('practice assignment: a user is assigned whatever their state but deactivated, and to a practice of any state [FR-P2-004, ST-P2-007]', async () => {
  await asPeople(async (login) => {
    for (const account of [suspended, disabled, frozen]) {
      wrote(await assign(login, account, p1));
      wrote(await assignAll(login, account));
      wrote(await unassign(login, account, p1));
      wrote(await unassignAll(login, account));
    }
    for (const practice of [p2, archived, deleting]) {
      wrote(await assign(login, user, practice));
      wrote(await unassign(login, user, practice));
    }
  });
});

test('practice assignment: nobody assigns or unassigns themselves, and nothing is written [FR-P2-085]', async () => {
  // As somebody wrote it by hand: what one holds oneself, one does not take away either.
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${admin}', false, '${p1}', 'in_force'), ('${firmA}', '${admin}', true, NULL, 'in_force')`,
  );
  const before = everything();
  await asPeople(async (login) => {
    for (const said of [
      await assign(login, admin, p1),
      await assign(login, admin, p2),
      await assignAll(login, admin),
      await unassign(login, admin, p1),
      await unassignAll(login, admin),
      // In whatever letters.
      await assign(login, admin.toUpperCase(), p2),
    ]) {
      assert.equal(said, '23514 own_rights');
    }
  });
  assert.equal(everything(), before);
});

test('practice assignment: whoever is no user of the firm, and what is no practice of it, are one answer [FR-P2-001, FR-P2-004]', async () => {
  // What a hand wrote before, so that there would be something to end.
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${deactivated}', false, '${p1}', 'in_force'), ('${firmA}', '${deactivated}', true, NULL, 'in_force'),
       ('${firmB}', '${userB}', false, '${pB}', 'in_force'), ('${firmB}', '${userB}', true, NULL, 'in_force')`,
  );
  const before = everything();
  await asPeople(async (login) => {
    for (const account of [userB, adminB, client, restoration, deactivated, nobody]) {
      for (const said of [
        await assign(login, account, p1),
        await assign(login, account, pB),
        await assignAll(login, account),
        await unassign(login, account, p1),
        await unassign(login, account, pB),
        await unassignAll(login, account),
      ]) {
        assert.deepEqual(said, none, account);
      }
    }
    for (const practice of [pB, nobody]) {
      assert.deepEqual(await assign(login, user, practice), none, practice);
      assert.deepEqual(await unassign(login, user, practice), none, practice);
    }
  });
  assert.equal(everything(), before);
});

test('practice assignment: only a person of the staff who may for the whole firm writes one [FR-P2-004, SR-P2-050, ADR-002, ADR-003]', async () => {
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${user}', false, '${p1}', 'in_force'), ('${firmA}', '${user}', true, NULL, 'in_force')`,
  );
  const before = everything();
  /** The four, and that what else is wrong is not told before. */
  const all = async (login: Client, stated: Stated | null): Promise<Said[]> => [
    await called(login, 'practice_assign', [user, p2], stated),
    await called(login, 'practice_unassign', [user, p1], stated),
    await called(login, everyPractice, [other], stated),
    await called(login, 'practices_unassign_all', [user], stated),
    await called(login, 'practice_assign', [admin, p2], stated),
    await called(login, 'practice_assign', [null, null], stated),
  ];
  const refused = Array(6).fill(notPermitted);
  await asPeople(async (login) => {
    for (const kind of kinds) {
      for (const origin of origins) {
        if (kind === 'staff' && origin === 'person') continue;
        const account = kind === 'platform' ? null : admin;
        const said = await all(login, { ...ofAdmin, account, kind, origin });
        // Some pairs are no scope at all: the writer of the scope refuses those itself.
        for (const one of said)
          assert.ok(typeof one === 'string' && ['42501', '22023'].includes(one), kind);
        if (kind !== 'platform' && kind !== 'link') assert.deepEqual(said, refused, kind);
      }
    }
    assert.deepEqual(await all(login, null), refused, 'no scope');
    const of = { firm: firmA, account: admin, all: true, practices: [] };
    assert.deepEqual(await all(login, of), refused, 'no permission');
    assert.deepEqual(
      await all(login, { ...of, permissions: ['user.role.assign', 'practice.view'] }),
      refused,
      'another permission',
    );
    // Held for assigned practices it reaches those, and an assignment is of the firm.
    for (const place of [
      { all: false, practices: [p1, p2] },
      { all: true, practices: [] },
    ]) {
      assert.deepEqual(
        await all(login, { ...ofAdmin, ...place, marks: ['assigned'] }),
        refused,
        'only for assigned practices',
      );
    }
    assert.equal(everything(), before);
    wrote(await assign(login, user, p2));
  });
});

test('practice assignment: a call that leaves out what it is about is refused and never means every practice [SR-P2-010]', async () => {
  await asPeople(async (login) => {
    for (const said of [
      await assign(login, null, p1),
      await assign(login, user, null),
      await unassign(login, null, p1),
      await unassign(login, user, null),
      await assignAll(login, null),
      await unassignAll(login, null),
    ]) {
      assert.equal(said, '22004');
    }
  });
  assert.deepEqual(standing(), []);
});

test('practice assignment: one login runs the four functions, and the owner has its rights alone [ADR-003]', async () => {
  const path = 'search_path=pg_catalog, pg_temp';
  assert.deepEqual(
    server
      .sql(
        database,
        `SELECT string_agg(p.oid::regprocedure::text || ' ' || p.prosecdef || ' ' || p.provolatile::text || ' '
                  || array_to_string(p.proconfig, ',') || ' '
                  || (SELECT coalesce(string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text)
                        FILTER (WHERE a.grantee <> p.proowner), '-') FROM aclexplode(p.proacl) a),
                  E'\\n' ORDER BY p.oid::regprocedure::text COLLATE "C")
           FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = '${owner}'
            -- Those of the roles stand in their own test, and that of a sign-in in session-open.test.ts.
            AND p.proname NOT LIKE 'role\\_%' AND p.proname NOT LIKE 'invitation\\_%'
            AND p.proname <> 'signer_hold'`,
      )
      .split('\n'),
    [
      `platform.assignee_held(uuid) false v ${path} -`,
      ...functions.map((one) => `${one} true v ${path} rcm_application`),
    ],
  );
  assert.deepEqual(
    server
      .sql(
        database,
        `SELECT string_agg(line, E'\\n' ORDER BY line) FROM (
           SELECT table_schema || '.' || table_name || ' ' || privilege_type || ' '
                    || string_agg(column_name, ',' ORDER BY column_name) AS line
             FROM information_schema.column_privileges WHERE grantee = '${owner}'
            GROUP BY table_schema, table_name, privilege_type) t`,
      )
      .split('\n'),
    [
      'identity.account SELECT firm_id,id,kind,state',
      'identity.account UPDATE version',
      // Of the firm whether it is being set up, and the lock of its row.
      'identity.firm SELECT id,state',
      'identity.firm UPDATE version',
      // Whom a firm invites is written by the same owner.
      'identity.invitation INSERT account_id,account_kind,attempts,code_hash,email_address,expires_at,firm_id,id,invited_at,invited_by,role_code,role_side,state,token_hash,version',
      'identity.invitation SELECT email_address,expires_at,firm_id,id,invited_at,state,version',
      'identity.invitation UPDATE attempts,code_hash,expires_at,state,token_hash,version',
      'identity.permission SELECT id,second_person,state',
      'identity.practice SELECT firm_id,id',
      'identity.practice_assignment INSERT account_id,account_kind,all_practices,ended_at,firm_id,given_at,given_by,id,practice_id,state,version',
      'identity.practice_assignment SELECT account_id,all_practices,firm_id,id,practice_id,state,version',
      'identity.practice_assignment UPDATE ended_at,state,version',
      // Who holds which role is written by the same owner.
      'identity.role SELECT code,id,release,state',
      'identity.role_grant INSERT account_id,account_kind,catalogue_release,ended_at,firm_id,given_at,given_by,id,role_code,role_side,state,version',
      'identity.role_grant SELECT account_id,firm_id,id,role_code,state,version',
      'identity.role_grant UPDATE ended_at,state,version',
      'identity.role_key SELECT code,side',
      'identity.role_permission SELECT permission_id,role_id,second_person',
    ],
  );
  // It has the right to change an account, for the lock of its row alone: no function does.
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FROM pg_proc WHERE pg_get_userbyid(proowner) = '${owner}'
          AND prosrc ~* '(update|into|from\\s+only|merge\\s+into)\\s+identity\\.account'`,
    ),
    '0',
  );
  // Of the logins one reads the rows, and none writes them.
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(DISTINCT grantee || ' ' || privilege_type, ',')
         FROM information_schema.column_privileges
        WHERE table_schema = 'identity' AND table_name = 'practice_assignment'
          AND grantee IN (${logins.map(({ name }) => `'${name}'`).join(', ')})`,
    ),
    'rcm_application SELECT',
  );
  for (const { name } of logins) {
    await connected(server.url(database, name), (login) =>
      inTransaction(login, async () => {
        for (const one of functions) {
          assert.equal(
            server.sql(database, `SELECT has_function_privilege('${name}', '${one}', 'EXECUTE')`),
            name === 'rcm_application' ? 't' : 'f',
            `${name}: ${one}`,
          );
        }
        for (const statement of [
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, state)
             VALUES ('${firmA}', '${user}', true, 'in_force')`,
          `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now()`,
          'DELETE FROM identity.practice_assignment',
          'SELECT given_by FROM identity.practice_assignment FOR NO KEY UPDATE',
          `SELECT platform.assignee_held('${user}')`,
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, `${name}: ${statement}`);
        }
      }),
    );
  }
});

test('practice assignment: under the scope of a firm the owner reads and writes no row of another, and nothing more of an account [FR-P2-001, ADR-002, ADR-003]', async () => {
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${user}', false, '${p1}', 'in_force'), ('${firmB}', '${userB}', false, '${pB}', 'in_force')`,
  );
  const given = (firm: string, account: string): string =>
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, state)
       VALUES ('${firm}', '${account}', true, 'in_force')`;
  const seen = {
    assignments: 'SELECT id FROM identity.practice_assignment',
    practices: 'SELECT id FROM identity.practice',
    accounts: 'SELECT id FROM identity.account',
    held: 'SELECT id FROM identity.account FOR NO KEY UPDATE',
    ended: `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now(), version = version + 1`,
  };
  await asSuperuser(async (client) => {
    for (const [stated, counts] of [
      [ofAdmin, [1, 4, 9, 9, 1]],
      [ofAdminB, [1, 1, 2, 2, 1]],
      [null, [0, 0, 0, 0, 0]],
    ] as const) {
      await inTransaction(client, async () => {
        if (stated !== null) await client.query(opens(stated));
        await client.query(`SET LOCAL ROLE ${owner}`);
        const found: (string | number)[] = [];
        for (const statement of Object.values(seen)) found.push(await attempt(client, statement));
        assert.deepEqual(found, counts, stated?.firm ?? 'no scope');
        // A row of another firm is written by none.
        for (const [firm, account] of [
          [firmA, user],
          [firmB, userB],
        ] as const) {
          assert.equal(
            await attempt(client, given(firm, account)),
            stated?.firm === firm ? 1 : notPermitted,
          );
        }
        for (const statement of [
          `UPDATE identity.account SET state = 'active'`,
          `UPDATE identity.account SET kind = 'firm_user'`,
          `UPDATE identity.account SET firm_id = '${firmA}'`,
          `UPDATE identity.account SET id = uuidv7()`,
          'DELETE FROM identity.account',
          `INSERT INTO identity.account (firm_id, kind, state) VALUES ('${firmA}', 'firm_user', 'active')`,
          'SELECT version FROM identity.account',
          'SELECT state FROM identity.practice',
          'SELECT id FROM identity.practice FOR SHARE',
          `UPDATE identity.practice SET state = 'active'`,
          'SELECT given_by FROM identity.practice_assignment',
          `UPDATE identity.practice_assignment SET account_id = '${user}'`,
          `UPDATE identity.practice_assignment SET firm_id = '${firmA}'`,
          `UPDATE identity.practice_assignment SET practice_id = '${p1}'`,
          'UPDATE identity.practice_assignment SET all_practices = true',
          `UPDATE identity.practice_assignment SET given_by = '${admin}'`,
          'DELETE FROM identity.practice_assignment',
          'SELECT id FROM identity.session',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      });
    }
  });
});

test('practice assignment: what the owner holds or ends is of the firm of the scope, whatever it may read [FR-P2-001, ADR-002]', async () => {
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${user}', false, '${p1}', 'in_force'), ('${firmB}', '${userB}', false, '${pB}', 'in_force')`,
  );
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens(ofAdminB));
      // Else the wall of what it reads would hide that of what it writes.
      for (const table of ['account', 'practice_assignment']) {
        await client.query(`ALTER POLICY ${owner}_select ON identity.${table} USING (true)`);
      }
      await client.query(`SET LOCAL ROLE ${owner}`);
      const found: (string | number)[] = [];
      for (const statement of [
        'SELECT id FROM identity.account',
        'SELECT id FROM identity.account FOR NO KEY UPDATE',
        'SELECT id FROM identity.practice_assignment',
        `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now()`,
      ]) {
        found.push(await attempt(client, statement));
      }
      assert.deepEqual(found, [11, 2, 2, 1]);
    });
  });
});

test('practice assignment: without the wall of the tables the functions themselves keep to the firm of the scope [FR-P2-001, ADR-002]', async () => {
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmB}', '${userB}', false, '${pB}', 'in_force'), ('${firmB}', '${userB}', true, NULL, 'in_force')`,
  );
  const before = everything();
  await asSuperuser(async (client) => {
    const { rows: walls } = await client.query<{ wall: string; stood: string }>(
      `SELECT format('ALTER POLICY %I ON %I.%I USING ', policyname, schemaname, tablename) AS wall, qual AS stood
         FROM pg_policies WHERE roles = '{${owner}}' AND qual IS NOT NULL`,
    );
    assert.equal(walls.length, 11);
    for (const { wall } of walls) await client.query(`${wall}(true)`);
    try {
      await asPeople(async (login) => {
        for (const said of [
          await assign(login, userB, p1),
          await assign(login, user, pB),
          await assignAll(login, userB),
          await unassign(login, userB, pB),
          await unassignAll(login, userB),
        ]) {
          assert.deepEqual(said, none);
        }
        assert.equal(everything(), before);
        wrote(await assign(login, user, p1));
      });
    } finally {
      for (const { wall, stood } of walls) await client.query(`${wall}(${stood})`);
    }
  });
});

test('practice assignment: nobody stands as the giver of their own, and a giver is of the firm [FR-P2-085, FR-P2-001]', async () => {
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      const statement = `INSERT INTO identity.practice_assignment
        (firm_id, account_id, all_practices, state, ended_at, given_by) VALUES ('${firmA}', '${user}', true, 'ended', now(), `;
      const said = async (by: string): Promise<string> => {
        await client.query('SAVEPOINT one');
        try {
          await client.query(`${statement}${by})`);
          return 'taken';
        } catch (error) {
          const { code, constraint } = error as DatabaseError;
          return `${code ?? ''} ${constraint ?? ''}`;
        } finally {
          await client.query('ROLLBACK TO one');
        }
      };
      assert.equal(await said(`'${user}'`), '23514 practice_assignment_given_by_another');
      assert.equal(await said(`'${admin}'`), 'taken');
      assert.equal(await said(`'${adminB}'`), '23503 practice_assignment_given_by');
      assert.equal(await said(`'${nobody}'`), '23503 practice_assignment_given_by');
      // A row from before has none, and the server of before writes none.
      assert.equal(await said('NULL'), 'taken');
    });
  });
});

test('practice assignment: of calls at once for one practice one writes, and those for two never stop each other, 20 times [FR-P2-004, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      // The login ends a wait for a lock after 300 ms, which a slow machine can take to a commit.
      for (const login of [one, two]) await login.query("SET lock_timeout = '10s'");
      for (let round = 0; round < 20; round += 1) {
        server.sql(database, 'DELETE FROM identity.practice_assignment');
        for (const give of [
          (login: Client) => assign(login, user, p1),
          (login: Client) => assignAll(login, user),
        ]) {
          const both = await Promise.all([one, two].map(give));
          const written = both.filter((said) => typeof said !== 'string' && said.changed);
          assert.equal(written.length, 1, JSON.stringify(both));
          const ids = both.map((said) => (typeof said === 'string' ? said : said.assignment));
          assert.equal(ids[0], ids[1]);
        }
        const [p, q] = await Promise.all([assign(one, other, p1), assign(two, other, p2)]);
        assert.notEqual(wrote(p), wrote(q));
        assert.deepEqual(
          standing()
            .map((line) => line.slice(0, 7).trim())
            .sort(),
          ['c2 P1 i', 'c2 all', 'c3 P1 i', 'c3 P2 i'],
        );

        // Given and taken away at once, in either order.
        const [given, taken] = await Promise.all([
          assign(one, other, archived),
          unassign(two, other, archived),
        ]);
        const id = wrote(given);
        const isTaken = typeof taken !== 'string' && taken.changed;
        assert.deepEqual(taken, isTaken ? { assignment: id, changed: true } : none);
        const line = standing().find((held) => held.includes('archived'));
        assert.equal(line, `c3 archived ${isTaken ? 'ended 2' : 'in_force 1'} by c1`);

        // What stands is taken away and given at once: it ends once, and at most one stands.
        const [gone, again] = await Promise.all([unassign(one, other, p1), assign(two, other, p1)]);
        wrote(gone);
        assert.ok(typeof again !== 'string' && again.assignment !== null);
        const rows = standing().filter((held) => held.startsWith('c3 P1'));
        assert.deepEqual(
          rows,
          again.changed
            ? ['c3 P1 ended 2 by c1', 'c3 P1 in_force 1 by c1']
            : ['c3 P1 ended 2 by c1'],
        );
      }
      // No row began before the one of its place had ended, whoever waited for whom.
      assert.equal(
        server.sql(
          database,
          `SELECT count(*) FROM identity.practice_assignment a
             JOIN identity.practice_assignment b
               ON b.account_id = a.account_id AND b.practice_id = a.practice_id AND b.given_at > a.given_at
            WHERE a.ended_at IS NULL OR b.given_at < a.ended_at OR a.ended_at < a.given_at`,
        ),
        '0',
      );
    }),
  );
});

test('practice assignment: a row ends after it was given, also by a call that began before it [FR-P2-004, SR-P2-054]', async () => {
  await asPeople((early) =>
    asPeople(async (login) => {
      await early.query('BEGIN');
      await early.query(opens(ofAdmin));
      wrote(await assign(login, user, p1));
      wrote(await assignAll(login, user));
      await early.query(callOf('practice_unassign', 2), [user, p1]);
      await early.query(callOf('practices_unassign_all', 1), [user]);
      await early.query('COMMIT');

      // And one that is given in the place of one that ended meanwhile.
      await early.query('BEGIN');
      await early.query(opens(ofAdmin));
      wrote(await assign(login, user, p1));
      wrote(await unassign(login, user, p1));
      await early.query(callOf('practice_assign', 2), [user, p1]);
      await early.query('COMMIT');
    }),
  );
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FILTER (WHERE ended_at >= given_at),
              max(ended_at) <= max(given_at) FILTER (WHERE state = 'in_force')
         FROM identity.practice_assignment`,
    ),
    '3|t',
  );
});

test('practice assignment: the user is held first, so that one deactivated meanwhile gets nothing [ADR-055, FR-P2-004]', async () => {
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
       ('${firmA}', '${other}', false, '${p2}', 'in_force'), ('${firmA}', '${other}', true, NULL, 'in_force')`,
  );
  const before = everything();
  const calls: [string, string[]][] = [
    ['practice_assign', [other, p1]],
    // Of what stands too: the row alone would not make it wait.
    ['practice_assign', [other, p2]],
    ['practice_unassign', [other, p2]],
    [everyPractice, [other]],
    ['practices_unassign_all', [other]],
  ];
  await asSuperuser((rival) =>
    asPeople(async (login) => {
      // The login ends a wait for a lock after 300 ms.
      await login.query("SET lock_timeout = '10s'");
      await login.query("SET statement_timeout = '10s'");
      const { rows } = await login.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = String(rows[0]?.pid);
      for (const [name, values] of calls) {
        await rival.query('BEGIN');
        await rival.query(
          `UPDATE identity.account SET state = 'deactivated' WHERE id = '${other}'`,
        );
        const said = called(login, name, values);
        for (let turn = 0; ; turn += 1) {
          const { rowCount } = await rival.query(
            `SELECT FROM pg_stat_activity WHERE pid = ${pid} AND wait_event_type = 'Lock'
                AND query LIKE '%${name}%'`,
          );
          // Read anew: the view keeps what it said for the rest of a transaction.
          await rival.query('SELECT pg_stat_clear_snapshot()');
          if (rowCount === 1) break;
          assert.ok(turn < 2000, `${name} does not wait`);
          await new Promise((next) => setTimeout(next, 2));
        }
        await rival.query('COMMIT');
        assert.deepEqual(await said, none, name);
        server.sql(database, `UPDATE identity.account SET state = 'active' WHERE id = '${other}'`);
        assert.equal(everything(), before, name);
      }
    }),
  );
});

test('practice assignment: a row that is written holds the user, and lets the check of a key through [ADR-055]', async () => {
  await asSuperuser((rival) =>
    asPeople(async (login) => {
      await login.query('BEGIN');
      await login.query(opens(ofAdmin));
      assert.deepEqual((await login.query(callOf(everyPractice, 1), [user])).rowCount, 1);
      await inTransaction(rival, async () => {
        const held = `SELECT FROM identity.account WHERE id = '${user}'`;
        assert.equal(await attempt(rival, `${held} FOR NO KEY UPDATE NOWAIT`), '55P03');
        assert.equal(await attempt(rival, `${held} FOR SHARE NOWAIT`), '55P03');
        assert.equal(await attempt(rival, `${held} FOR KEY SHARE NOWAIT`), 1);
        // Of the others the giver alone, whom the new row refers to.
        assert.equal(
          await attempt(
            rival,
            `SELECT FROM identity.account WHERE id NOT IN ('${user}', '${admin}') FOR UPDATE NOWAIT`,
          ),
          9,
        );
      });
      await login.query('ROLLBACK');
    }),
  );
});

test('practice assignment: the scope is asked no more often, and no more is read, for a user with 2,000 practices [ADR-002, NF-P1-02]', async (t) => {
  const many = 2000;
  const filled = `
    INSERT INTO identity.practice (id, firm_id, state)
      SELECT ('0193b000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, '${firmA}', 'active'
        FROM generate_series(1, ${String(many)}) n;
    INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
      SELECT firm_id, '${user}', false, id, 'in_force' FROM identity.practice WHERE id::text LIKE '0193b%';
    ANALYZE identity.practice_assignment, identity.practice;`;
  /** How often a call of each asks who the scope is of. */
  const asks = (): Promise<Record<string, number>[]> =>
    asSuperuser(async () => {
      const said: Record<string, number>[] = [];
      for (const [name, values] of [
        ['practice_assign', [user, p1]],
        ['practice_unassign', [user, p1]],
        [everyPractice, [user]],
        ['practices_unassign_all', [user]],
      ] as const) {
        said.push(
          await asSuperuser(async (client) => {
            await client.query('BEGIN');
            await client.query("SET LOCAL track_functions = 'all'");
            await client.query(opens(ofAdmin));
            await client.query('SET LOCAL ROLE rcm_application');
            await client.query(callOf(name, values.length), [...values]);
            await client.query('RESET ROLE');
            const { rows } = await client.query<{ name: string; calls: number }>(
              `SELECT funcname AS name, calls::integer FROM pg_stat_xact_user_functions
                WHERE funcname LIKE 'scope\\_%' AND funcname NOT IN ('scope_write', 'scope_open_for_test') ORDER BY 1`,
            );
            await client.query('COMMIT');
            return Object.fromEntries(rows.map(({ name: one, calls }) => [one, calls]));
          }),
        );
      }
      return said;
    });
  const few = await asks();
  assert.ok(few.every((one) => (one.scope_firm ?? 0) > 0));
  server.sql(database, filled);
  try {
    assert.deepEqual(await asks(), few);
    const took: number[] = [];
    await asPeople(async (login) => {
      for (let round = 0; round < 200; round += 1) {
        await login.query('BEGIN');
        await login.query(opens(ofAdmin));
        const at = performance.now();
        await login.query(callOf('practice_assign', 2), [user, p1]);
        took.push(performance.now() - at);
        await login.query('ROLLBACK');
      }
    });
    const median = took.sort((a, b) => a - b)[took.length / 2] ?? 0;
    t.diagnostic(`practice_assign beside ${String(many)}: ${median.toFixed(2)} ms at the median`);
  } finally {
    server.sql(
      database,
      `DELETE FROM identity.practice_assignment; DELETE FROM identity.practice WHERE id::text LIKE '0193b%'`,
    );
  }
});
