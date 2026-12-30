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
const permission = 'user.role.assign';
const notPermitted = '42501';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
/** Users of the first firm: three who can administer it, and whoever is given a role. */
const [admin, second, third] = [uuid('c1'), uuid('c2'), uuid('c3')];
const [user, other] = [uuid('c4'), uuid('c5')];
const [suspended, disabled, frozen, deactivated] = ['d1', 'd2', 'd3', 'd4'].map(uuid) as [
  string,
  string,
  string,
  string,
];
const [client, restoration] = [uuid('d5'), uuid('d6')];
const [adminB, userB] = [uuid('e1'), uuid('e2')];
const nobody = uuid('ff');

const administrator = 'firm_administrator';
/** What each invented role holds in its version in force: a `2` asks for a second person. */
const roles: Record<string, string[]> = {
  poster: ['claim.read', 'claim.post'],
  coder: ['claim.read'],
  lead: ['claim.read', 'claim.write_off 2'],
  // Its cell asks for nobody, and the permission says that two give it.
  signer: ['claim.read', 'claim.sign'],
  // Without a cell of two people: it is refused by its name alone.
  [administrator]: [permission],
  client_user: ['claim.read'],
  support: ['claim.read'],
};
const sideOf = (role: string): string =>
  role === 'client_user' ? 'client' : role === 'support' ? 'operator' : 'firm';

/** A version of a role with its cells, in force or as it is said to stand. */
const version = (role: string, number: number, cells: string[], state = 'in_force'): string =>
  [
    `INSERT INTO identity.role (code, name, version, release, state)
       VALUES ('${role}', '${role}', ${String(number)}, 'r${String(number)}', '${state}');`,
    ...cells
      .map((cell) => cell.split(' '))
      .map(
        ([name = '', two]) =>
          `INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
           SELECT r.id, p.id, 'firm', ${String(two === '2')} FROM identity.role r, identity.permission p
            WHERE r.code = '${role}' AND r.version = ${String(number)} AND p.name = '${name}';`,
      ),
  ].join('\n');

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
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ${[
         ...[admin, second, third, user, other].map((id) => account(id)),
         account(suspended, firmA, 'firm_user', 'suspended'),
         account(disabled, firmA, 'firm_user', 'disabled'),
         account(frozen, firmA, 'firm_user', 'frozen'),
         account(deactivated, firmA, 'firm_user', 'deactivated'),
         account(client, firmA, 'client_user'),
         account(restoration, firmA, 'restoration'),
         ...[adminB, userB].map((id) => account(id, firmB)),
       ].join(', ')};
     INSERT INTO identity.permission_key (name, permission_group) VALUES
       ('${permission}', 'administration'), ('claim.read', 'read'), ('claim.post', 'work'), ('claim.write_off', 'work'), ('claim.sign', 'approval');
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
     SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force' FROM identity.permission_key;
     UPDATE identity.permission SET second_person = true WHERE name = 'claim.sign';
     INSERT INTO identity.role_key (code, side) VALUES
       ${[...Object.keys(roles), 'gone'].map((role) => `('${role}', '${sideOf(role)}')`).join(', ')};
     ${Object.entries(roles)
       .map(([role, cells]) => version(role, 1, cells))
       .join('\n')}
     ${version('gone', 1, ['claim.read'], 'withdrawn')}`,
  );
});
beforeEach(() => {
  server.sql(database, 'DELETE FROM identity.role_grant');
});

const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_application'), work);

const by = (account: string, firm = firmA): Stated => ({
  firm,
  account,
  permissions: [permission],
});

interface Written {
  role_grant: string | null;
  changed: boolean;
}
type Said = Written | string;
/** Nothing of this firm by that name. */
const none: Written = { role_grant: null, changed: false };

const callOf = (name: string): string => `SELECT role_grant, changed FROM platform.${name}($1, $2)`;

/** One call in a transaction of its own under the scope: what it said, or why it was refused. */
async function called(
  login: Client,
  name: string,
  values: (string | null)[],
  stated: Stated | null = by(admin),
): Promise<Said> {
  await login.query('BEGIN');
  try {
    if (stated !== null) await login.query(opens(stated));
    const { rows } = await login.query<Written>(callOf(name), values);
    await login.query('COMMIT');
    assert.equal(rows.length, 1);
    return rows[0] ?? 'nothing';
  } catch (error) {
    await login.query('ROLLBACK');
    const { code, constraint } = error as DatabaseError;
    return [code, constraint].filter((one) => one !== undefined).join(' ');
  }
}
const give = (login: Client, account: string | null, role: string | null, stated?: Stated | null) =>
  called(login, 'role_give', [account, role], stated);
const end = (login: Client, account: string | null, role: string | null, stated?: Stated | null) =>
  called(login, 'role_end', [account, role], stated);

/** The row that a call wrote. A call that wrote none fails the test. */
function wrote(said: Said): string {
  assert.ok(typeof said !== 'string' && said.changed, JSON.stringify(said));
  assert.ok(said.role_grant);
  return said.role_grant;
}
const lastTwo = '23514 last_administrators';
const ofTwo = '23514 second_person';

/** Grants that a hand wrote: they name no giver and no release. */
const hold = (role: string, ...accounts: string[]): void => {
  server.sql(
    database,
    `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     SELECT firm_id, id, kind, '${role}', '${sideOf(role)}', 'in_force'
       FROM identity.account WHERE id IN (${accounts.map((id) => `'${id}'`).join(', ')})`,
  );
};
/** Every grant, oldest first: whose, of what, how it stands, its version, who gave it by what release. */
function standing(): string[] {
  const said = server.sql(
    database,
    `SELECT string_agg(concat_ws(' ', right(account_id::text, 2), role_code, state, version, 'by',
              coalesce(right(given_by::text, 2), 'nobody'), coalesce(catalogue_release, 'none')), E'\\n' ORDER BY given_at, id)
       FROM identity.role_grant`,
  );
  return said === '' ? [] : said.split('\n');
}
const everything = (): string =>
  server.sql(
    database,
    `SELECT md5(concat((SELECT string_agg(g::text, ',' ORDER BY g.id) FROM identity.role_grant g),
                       (SELECT string_agg(a::text, ',' ORDER BY a.id) FROM identity.account a),
                       (SELECT string_agg(f::text, ',' ORDER BY f.id) FROM identity.firm f)))`,
  );

/** What the opener of the staff says that a user holds at their next request. */
async function opened(login: Client, account: string): Promise<string[]> {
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
    const { rows } = await login.query<{ permissions: string[] }>(
      'SELECT permissions FROM platform.scope_begin($1)',
      [token],
    );
    assert.ok(rows[0]);
    return rows[0].permissions.sort();
  });
}

/** Until a call of the login stands before a lock. */
async function waits(rival: Client, pid: number, name: string): Promise<void> {
  for (let turn = 0; ; turn += 1) {
    const { rowCount } = await rival.query(
      `SELECT FROM pg_stat_activity WHERE pid = ${String(pid)} AND wait_event_type = 'Lock' AND query LIKE '%${name}%'`,
    );
    // Read anew: the view keeps what it said for the rest of a transaction.
    await rival.query('SELECT pg_stat_clear_snapshot()');
    if (rowCount === 1) return;
    assert.ok(turn < 2000, `${name} does not wait`);
    await new Promise((next) => setTimeout(next, 2));
  }
}
/** The login ends a wait for a lock after 300 ms, which a slow machine can take to a commit. */
async function patient(login: Client): Promise<number> {
  await login.query("SET lock_timeout = '10s'");
  const { rows } = await login.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return rows[0]?.pid ?? 0;
}

test('role grant: a user is given a role, with its giver and its release, and holds its permissions at the next request [FR-P2-027, FR-P2-029]', async () => {
  await asPeople(async (login) => {
    assert.deepEqual(await opened(login, user), []);
    const id = wrote(await give(login, user, 'poster'));
    assert.deepEqual(standing(), ['c4 poster in_force 1 by c1 r1']);
    assert.equal(
      server.sql(
        database,
        `SELECT id, firm_id, account_kind, role_side, ended_at IS NULL FROM identity.role_grant`,
      ),
      `${id}|${firmA}|firm_user|firm|t`,
    );
    assert.deepEqual(await opened(login, user), ['claim.post', 'claim.read']);
    assert.deepEqual(await opened(login, other), []);
    wrote(await give(login, user, 'coder'));
    wrote(await end(login, user, 'poster'));
    assert.deepEqual(await opened(login, user), ['claim.read']);
  });
});

test('role grant: a role that asks for a second person, and that of the administrator, are given by nobody alone [FR-P2-029, FR-P2-128]', async () => {
  // Also where it stands: nothing is said of what the user holds.
  hold('lead', other);
  const before = everything();
  await asPeople(async (login) => {
    for (const role of ['lead', 'signer', administrator]) {
      for (const account of [user, other]) {
        assert.equal(await give(login, account, role), ofTwo, role);
      }
    }
  });
  assert.equal(everything(), before);
});

test('role grant: the version of the role that is in force says whether one person may give it [FR-P2-029, FR-P2-128]', async () => {
  const next = (role: string, number: number, cells: string[]): void => {
    server.sql(
      database,
      `UPDATE identity.role SET state = 'replaced' WHERE code = '${role}' AND state = 'in_force';
       ${version(role, number, cells)}`,
    );
  };
  await asPeople(async (login) => {
    const given = wrote(await give(login, user, 'coder'));
    next('coder', 2, ['claim.read', 'claim.write_off 2']);
    try {
      assert.equal(await give(login, other, 'coder'), ofTwo);
      // What was given before stands, and holds what the role holds now.
      assert.deepEqual(standing(), ['c4 coder in_force 1 by c1 r1']);
      assert.deepEqual(await opened(login, user), ['claim.read', 'claim.write_off']);
      assert.deepEqual(await end(login, user, 'coder'), { role_grant: given, changed: true });
    } finally {
      next('coder', 3, ['claim.read']);
    }
    // The cell of a version that was replaced counts no more.
    wrote(await give(login, other, 'coder'));
    assert.equal(standing().at(-1), 'c5 coder in_force 1 by c1 r3');
  });
});

test('role grant: the version of a permission that is in force says whether two people give it [FR-P2-128, FR-P2-131, LD-226]', async () => {
  /** A version more of a permission, which the version of the role that is in force holds too. */
  const next = (number: number, isOfTwo: boolean): void => {
    server.sql(
      database,
      `UPDATE identity.permission SET state = 'replaced' WHERE name = 'claim.post' AND state = 'in_force';
       INSERT INTO identity.permission
         (name, version, allows, permission_group, data_class, grantable, widest_scope, agent, release, state, second_person)
       VALUES ('claim.post', ${String(number)}, 'invented', 'work', 'C3', 'yes', 'firm', false, 'r${String(number)}', 'in_force', ${String(isOfTwo)});
       INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
       SELECT r.id, p.id, 'firm', false FROM identity.role r, identity.permission p
        WHERE r.code = 'poster' AND r.state = 'in_force' AND p.name = 'claim.post' AND p.state = 'in_force'`,
    );
  };
  const more = `SELECT id FROM identity.permission WHERE name = 'claim.post' AND version > 1`;
  await asPeople(async (login) => {
    try {
      next(2, true);
      assert.equal(await give(login, user, 'poster'), ofTwo);
      // The role still names the version that was replaced, by which it opens nothing.
      next(3, false);
      wrote(await give(login, user, 'poster'));
    } finally {
      server.sql(
        database,
        `DELETE FROM identity.role_permission WHERE permission_id IN (${more});
         DELETE FROM identity.permission WHERE id IN (${more});
         UPDATE identity.permission SET state = 'in_force' WHERE name = 'claim.post'`,
      );
    }
  });
});

test('role grant: any role of a user is taken away by one person, and is not held at the next request [FR-P2-128, ST-P2-007]', async () => {
  hold(administrator, second, third, user);
  hold('lead', user);
  hold('gone', user);
  await asPeople(async (login) => {
    wrote(await give(login, user, 'poster'));
    wrote(await give(login, other, 'poster'));
    assert.ok((await opened(login, user)).includes(permission));
    for (const role of ['poster', 'lead', administrator]) wrote(await end(login, user, role));
    assert.deepEqual(await opened(login, user), []);
    // One that a release withdrew: the grant stands and opens nothing, and is given no more.
    assert.deepEqual(await give(login, user, 'gone'), none);
    wrote(await end(login, user, 'gone'));
    assert.deepEqual(
      standing()
        .filter((line) => line.startsWith('c4'))
        .sort(),
      [
        'c4 firm_administrator ended 2 by nobody none',
        'c4 gone ended 2 by nobody none',
        'c4 lead ended 2 by nobody none',
        'c4 poster ended 2 by c1 r1',
      ],
    );
    assert.deepEqual(await opened(login, other), ['claim.post', 'claim.read']);
  });
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FROM identity.role_grant WHERE ended_at >= given_at AND ended_at <= clock_timestamp()`,
    ),
    '4',
  );
});

test('role grant: a firm keeps two administrators who are active, unless it is being set up [FR-P1-032]', async () => {
  const stateOf = (state: string): string =>
    server.sql(database, `UPDATE identity.firm SET state = '${state}' WHERE id = '${firmA}'`);
  // Beside them two of another firm, who are none of these.
  hold(administrator, admin, second, third, adminB, userB);
  await asPeople(async (login) => {
    wrote(await end(login, third, administrator));
    const two = everything();
    assert.equal(await end(login, second, administrator), lastTwo);
    assert.equal(everything(), two);

    // Whoever is not active does not count, whatever their state, nor who holds another role.
    hold(administrator, suspended, disabled, frozen, deactivated);
    hold('lead', user, other);
    assert.equal(await end(login, second, administrator), lastTwo);
    // One of them is ended while two who are active stay.
    wrote(await end(login, suspended, administrator));
    hold(administrator, third);
    wrote(await end(login, second, administrator));
    assert.equal(await end(login, third, administrator), lastTwo);
    // Another role of an administrator is no matter of the rule.
    wrote(await give(login, third, 'coder'));
    wrote(await end(login, third, 'coder'));
    // Nor is one who does not hold it: there is nothing to take away.
    assert.deepEqual(await end(login, user, administrator), none);

    // Of one who is active and one who is suspended neither is taken away, though the end of the
    // second would leave as many who are active: module 19 decides whether that stays.
    server.sql(
      database,
      `UPDATE identity.role_grant SET state = 'ended', ended_at = now()
        WHERE firm_id = '${firmA}' AND account_id <> '${third}' AND state = 'in_force'`,
    );
    hold(administrator, suspended);
    for (const account of [suspended, third]) {
      assert.equal(await end(login, account, administrator), lastTwo);
    }

    try {
      for (const state of ['suspended_contract', 'suspended_security', 'leaving']) {
        stateOf(state);
        assert.equal(await end(login, third, administrator), lastTwo, state);
      }
      stateOf('setup');
      wrote(await end(login, third, administrator));
    } finally {
      stateOf('active');
    }
  });
});

test('role grant: nobody changes their own, and nothing is written [FR-P2-085]', async () => {
  hold(administrator, admin, second, third);
  hold('poster', admin);
  const before = everything();
  await asPeople(async (login) => {
    for (const said of [
      await give(login, admin, 'coder'),
      await give(login, admin, 'poster'),
      await give(login, admin, administrator),
      await end(login, admin, 'poster'),
      await end(login, admin, administrator),
      await end(login, admin, 'coder'),
      // In whatever letters.
      await end(login, admin.toUpperCase(), 'poster'),
    ]) {
      assert.equal(said, '23514 own_rights');
    }
  });
  assert.equal(everything(), before);
});

test('role grant: what stands is not written twice, and what does not stand is not taken away [FR-P2-027]', async () => {
  await asPeople(async (login) => {
    assert.deepEqual(await end(login, user, 'poster'), none, 'nothing was given');
    // Where the firm has no administrator at all, too: nothing was to be taken away.
    assert.deepEqual(await end(login, user, administrator), none);
    const first = wrote(await give(login, user, 'poster'));
    const before = everything();
    const again = await give(login, user, 'poster', by(second));
    assert.deepEqual(again, { role_grant: first, changed: false });
    assert.equal(everything(), before);

    assert.equal(wrote(await end(login, user, 'poster')), first);
    const ended = everything();
    assert.deepEqual(await end(login, user, 'poster'), none, 'it has ended');
    assert.equal(everything(), ended);
    // Given again it is a new row, and the one that ended is kept.
    assert.notEqual(wrote(await give(login, user, 'poster')), first);
    assert.deepEqual(standing(), ['c4 poster ended 2 by c1 r1', 'c4 poster in_force 1 by c1 r1']);
  });
});

test('role grant: whoever is no user of the firm, and what is no role of one, are one answer [FR-P2-001, FR-P2-090]', async () => {
  hold('poster', deactivated, userB);
  hold('lead', deactivated, userB);
  hold('client_user', client);
  const before = everything();
  await asPeople(async (login) => {
    for (const account of [userB, adminB, client, restoration, deactivated, nobody]) {
      for (const role of ['poster', 'lead', administrator, 'client_user', 'unknown']) {
        assert.deepEqual(await give(login, account, role), none, `${account} ${role}`);
        assert.deepEqual(await end(login, account, role), none, `${account} ${role}`);
      }
    }
    for (const role of ['unknown', 'support', 'client_user', 'gone', '', 'x'.repeat(41)]) {
      assert.deepEqual(await give(login, user, role), none, role);
      assert.deepEqual(await end(login, user, role), none, role);
    }
    assert.equal(everything(), before);
    // In every other state a user of the firm has roles given and taken away.
    for (const account of [suspended, disabled, frozen]) {
      wrote(await give(login, account, 'poster'));
      wrote(await end(login, account, 'poster'));
    }
  });
});

test('role grant: a call that leaves out whom or what it is about is refused [SR-P2-010]', async () => {
  await asPeople(async (login) => {
    for (const call of [give, end]) {
      assert.equal(await call(login, null, 'poster'), '22004');
      assert.equal(await call(login, user, null), '22004');
    }
  });
  assert.deepEqual(standing(), []);
});

test('role grant: only a person of the staff who may for the whole firm writes one [FR-P2-029, SR-P2-050, ADR-002, ADR-003]', async () => {
  hold('poster', user);
  const before = everything();
  /** Both, and that what else is wrong is not told before. */
  const all = async (login: Client, stated: Stated | null): Promise<Said[]> => [
    await give(login, user, 'coder', stated),
    await end(login, user, 'poster', stated),
    await give(login, user, 'lead', stated),
    await give(login, admin, 'coder', stated),
    await end(login, null, null, stated),
  ];
  const refused = Array(5).fill(notPermitted);
  await asPeople(async (login) => {
    for (const kind of kinds) {
      for (const origin of origins) {
        if (kind === 'staff' && origin === 'person') continue;
        const account = kind === 'platform' ? null : admin;
        const said = await all(login, { ...by(admin), account, kind, origin });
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
      await all(login, { ...of, permissions: ['practice.assign', 'role.custom.manage'] }),
      refused,
      'another permission',
    );
    assert.deepEqual(
      await all(login, { ...of, permissions: [permission], marks: ['assigned'] }),
      refused,
      'only for assigned practices',
    );
    assert.equal(everything(), before);
    wrote(await give(login, user, 'coder'));
  });
});

test('role grant: one login runs the two functions, and the owner has its rights alone [ADR-003]', async () => {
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
           FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = '${owner}' AND p.proname LIKE 'role\\_%'`,
      )
      .split('\n'),
    [
      `platform.role_change_checked(uuid,text) false v ${path} -`,
      `platform.role_end(uuid,text) true v ${path} rcm_application`,
      `platform.role_give(uuid,text) true v ${path} rcm_application`,
      `platform.role_holder_held(uuid) false v ${path} -`,
    ],
  );
  // The rights to change an account and a firm are for the lock of the row alone.
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FROM pg_proc WHERE pg_get_userbyid(proowner) = '${owner}'
          AND prosrc ~* '(update|into|from\\s+only|merge\\s+into)\\s+identity\\.(account|firm)\\M'`,
    ),
    '0',
  );
  const held = (table: string, who: string): string =>
    server.sql(
      database,
      `SELECT string_agg(line, ', ' ORDER BY line) FROM (
         SELECT DISTINCT grantee || ' ' || privilege_type AS line FROM information_schema.column_privileges
          WHERE table_schema = 'identity' AND table_name = '${table}' AND ${who}) t`,
    );
  const aLogin = `grantee IN (${logins.map(({ name }) => `'${name}'`).join(', ')})`;
  assert.equal(held('role_grant', aLogin), 'rcm_application SELECT');
  // The logins gained nothing with the lock of the firm.
  assert.equal(held('firm', aLogin), 'rcm_application SELECT');
  assert.equal(held('firm', `privilege_type = 'UPDATE' AND ${aLogin}`), '');
  for (const { name } of logins) {
    await connected(server.url(database, name), (login) =>
      inTransaction(login, async () => {
        for (const one of ['platform.role_end(uuid,text)', 'platform.role_give(uuid,text)']) {
          assert.equal(
            server.sql(database, `SELECT has_function_privilege('${name}', '${one}', 'EXECUTE')`),
            name === 'rcm_application' ? 't' : 'f',
            `${name}: ${one}`,
          );
        }
        for (const statement of [
          `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
             VALUES ('${firmA}', '${user}', 'firm_user', 'poster', 'firm', 'in_force')`,
          `UPDATE identity.role_grant SET state = 'ended', ended_at = now()`,
          'DELETE FROM identity.role_grant',
          'SELECT given_by FROM identity.role_grant FOR NO KEY UPDATE',
          'SELECT id FROM identity.firm FOR NO KEY UPDATE',
          'UPDATE identity.firm SET version = version',
          `SELECT platform.role_change_checked('${user}', 'poster')`,
          `SELECT platform.role_holder_held('${user}')`,
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, `${name}: ${statement}`);
        }
      }),
    );
  }
});

test('role grant: under the scope of a firm the owner reads and writes no row of another, and of a firm holds its row alone [FR-P2-001, FR-P1-032, ADR-002, ADR-003]', async () => {
  hold('poster', user, userB);
  const given = (firm: string, account: string): string =>
    `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       VALUES ('${firm}', '${account}', 'firm_user', 'coder', 'firm', 'in_force')`;
  const seen = [
    'SELECT id FROM identity.role_grant',
    'SELECT id, state FROM identity.firm',
    'SELECT id FROM identity.firm FOR NO KEY UPDATE',
    'UPDATE identity.firm SET version = 2',
    `UPDATE identity.role_grant SET state = 'ended', ended_at = now(), version = version + 1`,
  ];
  const cases = [
    [by(admin), 1],
    [by(adminB, firmB), 1],
    [null, 0],
  ] as const;
  await asSuperuser(async (rival) => {
    for (const [stated, count] of cases) {
      for (const isOpen of [false, true]) {
        await inTransaction(rival, async () => {
          if (stated !== null) await rival.query(opens(stated));
          // Else the wall of what it reads would hide that of what it writes.
          if (isOpen) {
            for (const table of ['firm', 'role_grant'])
              await rival.query(`ALTER POLICY ${owner}_select ON identity.${table} USING (true)`);
          }
          await rival.query(`SET LOCAL ROLE ${owner}`);
          const found: (string | number)[] = [];
          for (const statement of seen) found.push(await attempt(rival, statement));
          const read = isOpen ? 2 : count;
          assert.deepEqual(found, [read, read, count, count, count], stated?.firm ?? 'no scope');
          for (const [firm, account] of [
            [firmA, user],
            [firmB, userB],
          ] as const) {
            const isOwn = stated?.firm === firm;
            assert.equal(await attempt(rival, given(firm, account)), isOwn ? 1 : notPermitted);
          }
          for (const statement of [
            `UPDATE identity.firm SET state = 'setup'`,
            'UPDATE identity.firm SET id = uuidv7()',
            'UPDATE identity.firm SET idle_limit_minutes = 30',
            'SELECT version FROM identity.firm',
            'SELECT time_zone FROM identity.firm',
            'DELETE FROM identity.firm',
            `INSERT INTO identity.firm (state, restricted_administration, time_zone) VALUES ('setup', false, 'America/Chicago')`,
            'SELECT given_by FROM identity.role_grant',
            `UPDATE identity.role_grant SET role_code = '${administrator}'`,
            `UPDATE identity.role_grant SET account_id = '${user}'`,
            `UPDATE identity.role_grant SET firm_id = '${firmA}'`,
            `UPDATE identity.role_grant SET given_by = '${admin}'`,
            'DELETE FROM identity.role_grant',
            'SELECT scope_mark FROM identity.role_permission',
            'UPDATE identity.role_permission SET second_person = false',
            'SELECT name FROM identity.role',
            'SELECT name FROM identity.permission',
            'UPDATE identity.permission SET second_person = false',
            `UPDATE identity.role SET state = 'in_force'`,
            `UPDATE identity.role_key SET side = 'firm'`,
          ]) {
            assert.equal(await attempt(rival, statement), notPermitted, statement);
          }
        });
      }
    }
  });
});

test('role grant: without the wall of the tables the functions themselves keep to the firm of the scope [FR-P2-001, FR-P1-032, ADR-002]', async () => {
  hold('poster', userB);
  // The other firm has administrators enough, were the count to ask for no firm.
  hold(administrator, adminB, userB, admin, second);
  const before = everything();
  await asSuperuser(async (rival) => {
    const { rows: walls } = await rival.query<{ wall: string; stood: string }>(
      `SELECT format('ALTER POLICY %I ON %I.%I USING ', policyname, schemaname, tablename) AS wall, qual AS stood
         FROM pg_policies WHERE roles = '{${owner}}' AND qual IS NOT NULL`,
    );
    assert.equal(walls.length, 11);
    for (const { wall } of walls) await rival.query(`${wall}(true)`);
    try {
      await asPeople(async (login) => {
        assert.deepEqual(await give(login, userB, 'coder'), none);
        assert.deepEqual(await end(login, userB, 'poster'), none);
        assert.deepEqual(await end(login, userB, administrator), none);
        assert.equal(await end(login, second, administrator), lastTwo);
        assert.equal(everything(), before);
        wrote(await give(login, user, 'coder'));
        // It holds the row of its own firm, and leaves that of the other.
        await inTransaction(login, async () => {
          await login.query(opens(by(admin)));
          await login.query(callOf('role_end'), [other, administrator]);
          await inTransaction(rival, async () => {
            const row = (id: string): string =>
              `SELECT FROM identity.firm WHERE id = '${id}' FOR NO KEY UPDATE NOWAIT`;
            assert.equal(await attempt(rival, row(firmA)), '55P03');
            assert.equal(await attempt(rival, row(firmB)), 1);
          });
        });
      });
    } finally {
      for (const { wall, stood } of walls) await rival.query(`${wall}(${stood})`);
    }
  });
});

test('role grant: one stands of a role, and nobody stands as the giver of their own [FR-P2-027, FR-P2-085, FR-P2-001]', async () => {
  await asSuperuser((rival) =>
    inTransaction(rival, async () => {
      const said = async (role: string, state: string, more: string): Promise<string> => {
        await rival.query('SAVEPOINT one');
        try {
          await rival.query(
            `INSERT INTO identity.role_grant
               (firm_id, account_id, account_kind, role_code, role_side, state, ended_at, given_by, catalogue_release)
             VALUES ('${firmA}', '${user}', 'firm_user', '${role}', 'firm', '${state}',
                     ${state === 'ended' ? 'now()' : 'NULL'}, ${more})`,
          );
          return 'taken';
        } catch (error) {
          await rival.query('ROLLBACK TO one');
          const { code, constraint } = error as DatabaseError;
          return `${code ?? ''} ${constraint ?? ''}`;
        }
      };
      // A row from before has neither, and the server of before writes neither.
      assert.equal(await said('poster', 'in_force', 'NULL, NULL'), 'taken');
      const again = await said('poster', 'in_force', `'${admin}', 'r1'`);
      assert.equal(again, '23505 role_grant_in_force');
      assert.equal(await said('coder', 'in_force', `'${admin}', 'r1'`), 'taken');
      for (let round = 0; round < 2; round += 1) {
        assert.equal(await said('poster', 'ended', `'${admin}', 'r1'`), 'taken');
      }
      for (const [more, refusal] of [
        [`'${user}', 'r1'`, '23514 role_grant_given_by_another'],
        [`'${adminB}', 'r1'`, '23503 role_grant_given_by'],
        [`'${nobody}', 'r1'`, '23503 role_grant_given_by'],
        [`NULL, '${'r'.repeat(41)}'`, '23514 role_grant_catalogue_release'],
      ] as const) {
        assert.equal(await said('poster', 'ended', more), refusal);
      }
    }),
  );
});

test('role grant: of calls at once for one role one writes, and given and taken away at once it ends in one order, 20 times [FR-P2-027, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 20; round += 1) {
        server.sql(database, 'DELETE FROM identity.role_grant');
        const both = await Promise.all([
          give(one, user, 'poster'),
          give(two, user, 'poster', by(second)),
        ]);
        const written = both.filter((said) => typeof said !== 'string' && said.changed);
        assert.equal(written.length, 1, JSON.stringify(both));
        const ids = both.map((said) => (typeof said === 'string' ? said : said.role_grant));
        assert.equal(ids[0], ids[1]);

        const [gone, again] = await Promise.all([
          end(one, user, 'poster'),
          give(two, user, 'poster'),
        ]);
        wrote(gone);
        assert.ok(typeof again !== 'string' && again.role_grant !== null, JSON.stringify(again));
        assert.equal(standing().length, again.changed ? 2 : 1);
      }
    }),
  );
});

test('role grant: of two administrators ended at once in a firm of three one stays, 20 times [FR-P1-032, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 20; round += 1) {
        server.sql(database, 'DELETE FROM identity.role_grant');
        hold(administrator, admin, second, third);
        // By the third of them, or by each other: whoever lost the role meanwhile had begun.
        const [first, last] = round % 2 === 0 ? [admin, admin] : [third, second];
        const both = await Promise.all([
          end(one, second, administrator, by(first)),
          end(two, third, administrator, by(last)),
        ]);
        const refused = both.filter((said) => said === lastTwo);
        const ended = both.filter((said) => typeof said !== 'string' && said.changed);
        assert.deepEqual([refused.length, ended.length], [1, 1], JSON.stringify(both));
        assert.equal(standing().filter((line) => line.includes('in_force')).length, 2);
      }
    }),
  );
});

test('role grant: the end of an administrator waits at the firm before it holds the user, and reads the state of then [FR-P1-032, ADR-055]', async () => {
  hold(administrator, admin, second);
  const setFirm = (state: string): string =>
    `UPDATE identity.firm SET state = '${state}' WHERE id = '${firmA}'`;
  await asSuperuser((rival) =>
    asPeople(async (login) => {
      const pid = await patient(login);
      // The firm leaves its set-up while the call waits.
      server.sql(database, setFirm('setup'));
      await rival.query('BEGIN');
      await rival.query(setFirm('active'));
      const said = end(login, second, administrator);
      await waits(rival, pid, 'role_end');
      const row = `SELECT FROM identity.account WHERE id = '${second}' FOR UPDATE NOWAIT`;
      assert.equal(await attempt(rival, row), 1, 'the user is not held yet');
      await rival.query('COMMIT');
      assert.equal(await said, lastTwo);

      // No other call holds the firm, nor waits for it.
      await rival.query('BEGIN');
      await rival.query(`SELECT FROM identity.firm WHERE id = '${firmA}' FOR NO KEY UPDATE`);
      hold('lead', second);
      wrote(await give(login, second, 'poster'));
      wrote(await end(login, second, 'lead'));
      await rival.query('ROLLBACK');

      // It holds the firm until it is over, and lets the check of a key through.
      await inTransaction(login, async () => {
        await login.query(opens(by(admin)));
        await login.query(callOf('role_end'), [user, administrator]);
        await inTransaction(rival, async () => {
          const firm = `SELECT FROM identity.firm WHERE id = '${firmA}'`;
          assert.equal(await attempt(rival, `${firm} FOR SHARE NOWAIT`), '55P03');
          assert.equal(await attempt(rival, `${firm} FOR KEY SHARE NOWAIT`), 1);
        });
      });
    }),
  );
  // As it is written: whether they may, the firm, the user, and only then the grant.
  const places = [
    'platform.role_change_checked',
    'FOR NO KEY UPDATE',
    'platform.role_holder_held',
    'UPDATE identity.role_grant',
  ].map((part) =>
    Number(
      server.sql(
        database,
        `SELECT position('${part}' IN prosrc) FROM pg_proc WHERE proname = 'role_end'`,
      ),
    ),
  );
  assert.ok(places.every((place) => place > 0));
  assert.deepEqual(
    places,
    [...places].sort((a, b) => a - b),
  );
});

test('role grant: a role given and an administrator ended at once never stop each other, 50 times [FR-P1-032, ADR-055]', async () => {
  hold(administrator, second, third);
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 50; round += 1) {
        hold(administrator, user);
        const [given, ended] = await Promise.all([
          give(one, user, 'poster'),
          end(two, user, administrator),
        ]);
        wrote(given);
        wrote(ended);
        wrote(await end(one, user, 'poster'));
      }
    }),
  );
});

test('role grant: the user is held first, so that one deactivated meanwhile gets nothing [ADR-055, FR-P2-029]', async () => {
  hold('poster', other);
  const before = everything();
  await asSuperuser((rival) =>
    asPeople(async (login) => {
      const pid = await patient(login);
      for (const [name, role] of [
        ['role_give', 'coder'],
        // Of what stands too: the row alone would not make it wait.
        ['role_give', 'poster'],
        ['role_end', 'poster'],
      ] as const) {
        await rival.query('BEGIN');
        await rival.query(
          `UPDATE identity.account SET state = 'deactivated' WHERE id = '${other}'`,
        );
        const said = called(login, name, [other, role]);
        await waits(rival, pid, name);
        await rival.query('COMMIT');
        assert.deepEqual(await said, none, name);
        server.sql(database, `UPDATE identity.account SET state = 'active' WHERE id = '${other}'`);
        assert.equal(everything(), before, name);
      }
    }),
  );
});

test('role grant: a row ends after it was given, also by a call that began before it [FR-P2-027, SR-P2-054]', async () => {
  await asPeople((early) =>
    asPeople(async (login) => {
      await early.query('BEGIN');
      await early.query(opens(by(admin)));
      wrote(await give(login, user, 'poster'));
      await early.query(callOf('role_end'), [user, 'poster']);
      await early.query('COMMIT');
      await early.query('BEGIN');
      await early.query(opens(by(admin)));
      wrote(await give(login, user, 'poster'));
      wrote(await end(login, user, 'poster'));
      await early.query(callOf('role_give'), [user, 'poster']);
      await early.query('COMMIT');
    }),
  );
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FILTER (WHERE ended_at >= given_at),
              max(ended_at) <= max(given_at) FILTER (WHERE state = 'in_force') FROM identity.role_grant`,
    ),
    '2|t',
  );
});

test('role grant: one index serves the opener, which reads the grants of its user and no table of them [ADR-004, NF-P1-02]', async () => {
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(indexrelid::regclass::text, ' ' ORDER BY indexrelid::regclass::text) FROM pg_index
        WHERE indrelid = 'identity.role_grant'::regclass`,
    ),
    'identity.role_grant_in_force identity.role_grant_pkey',
  );
  const many = `id::text LIKE '0193a000-0000-7000-9000-%'`;
  const token = randomBytes(32).toString('base64url');
  server.sql(
    database,
    `INSERT INTO identity.account (id, firm_id, kind, state)
       SELECT ('0193a000-0000-7000-9000-' || lpad(n::text, 12, '0'))::uuid, '${firmA}', 'firm_user', 'active'
         FROM generate_series(1, 5000) AS n;
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       SELECT firm_id, id, kind, 'poster', 'firm', 'in_force' FROM identity.account WHERE ${many} OR id = '${user}';
     INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firmA}', '${user}', decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
             clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');
     ANALYZE identity.role_grant;`,
  );
  try {
    // A connection of its own, whose counts begin at nothing.
    await asSuperuser((alone) =>
      inTransaction(alone, async () => {
        const { rows } = await alone.query<{ permissions: string[] }>(
          'SELECT permissions FROM platform.scope_begin($1)',
          [token],
        );
        assert.deepEqual(rows[0]?.permissions.sort(), ['claim.post', 'claim.read']);
        // How often this transaction began to read the table and each of its indexes.
        const read = await alone.query<{ line: string }>(
          `SELECT relname || ' ' || pg_stat_get_xact_numscans(oid) AS line FROM pg_class
            WHERE relname IN ('role_grant', 'role_grant_in_force', 'role_grant_pkey') ORDER BY relname`,
        );
        assert.deepEqual(
          read.rows.map(({ line }) => line),
          ['role_grant 0', 'role_grant_in_force 1', 'role_grant_pkey 0'],
        );
      }),
    );
  } finally {
    server.sql(
      database,
      `DELETE FROM identity.role_grant; DELETE FROM identity.account WHERE ${many}; ANALYZE identity.role_grant;`,
    );
  }
});
