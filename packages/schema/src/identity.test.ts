import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { functions } from './functions.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { migrationsSql, openerSql, opens, permissionsOf } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const [a1, a2, b1, b2] = [uuid('a1'), uuid('a2'), uuid('b1'), uuid('b2')];
const people = {
  admin: { account: uuid('c1'), firm: firmA, kind: 'firm_user', session: uuid('e1') },
  biller: { account: uuid('c2'), firm: firmA, kind: 'firm_user', session: uuid('e2') },
  newcomer: { account: uuid('c3'), firm: firmA, kind: 'firm_user', session: uuid('e3') },
  client: { account: uuid('c4'), firm: firmA, kind: 'client_user', session: uuid('e4') },
  restored: { account: uuid('c5'), firm: firmA, kind: 'restoration', session: uuid('e5') },
  adminB: { account: uuid('d1'), firm: firmB, kind: 'firm_user', session: uuid('e6') },
} as const;
type Person = keyof typeof people;

/** A token as sign-in will make one: 32 bytes, 43 characters. Invented here, from a name. */
const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

const notPermitted = '42501';
const alreadyUnderWay = '25001';
const noSuchRow = '23503';
const alreadyThere = '23505';
const notAllowed = '23514';
const customerTables = [
  'firm',
  'practice',
  'account',
  'role_grant',
  'practice_assignment',
  'location_setting',
];
const lists = ['permission_key', 'permission', 'role_key', 'role', 'role_permission'];

const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'),
       ('${b1}', '${firmB}', 'active'), ('${b2}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
${Object.values(people)
  .map(({ account, firm, kind }) => `('${account}', '${firm}', '${kind}', 'active')`)
  .join(', ')};
INSERT INTO identity.permission_key (name, permission_group) VALUES
  ('user.role.assign', 'administration'), ('practice.assign', 'administration'),
  ('firm.location.manage', 'settings'), ('claim.read', 'read'), ('claim.work', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force'
  FROM identity.permission_key;
INSERT INTO identity.role_key (code, side)
VALUES ('firm_administrator', 'firm'), ('biller', 'firm'), ('client_user', 'client');
INSERT INTO identity.role (code, name, version, release, state)
SELECT code, code, 1, 'r1', 'in_force' FROM identity.role_key;
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, cell.mark, false
  FROM (VALUES ('firm_administrator', 'user.role.assign', 'firm'),
               ('firm_administrator', 'practice.assign', 'firm'),
               ('firm_administrator', 'firm.location.manage', 'firm'),
               ('firm_administrator', 'claim.read', 'firm'),
               ('firm_administrator', 'claim.work', 'assigned'),
               ('biller', 'claim.read', 'assigned'), ('biller', 'claim.work', 'assigned'),
               ('client_user', 'claim.read', 'assigned')) cell (code, name, mark)
  JOIN identity.role r ON r.code = cell.code
  JOIN identity.permission p ON p.name = cell.name;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state) VALUES
  ('${firmA}', '${people.admin.account}', 'firm_user', 'firm_administrator', 'firm', 'in_force'),
  ('${firmA}', '${people.admin.account}', 'firm_user', 'biller', 'firm', 'in_force'),
  ('${firmA}', '${people.biller.account}', 'firm_user', 'biller', 'firm', 'in_force'),
  ('${firmA}', '${people.client.account}', 'client_user', 'client_user', 'client', 'in_force'),
  ('${firmB}', '${people.adminB.account}', 'firm_user', 'firm_administrator', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
  ('${firmA}', '${people.admin.account}', true, NULL, 'in_force'),
  ('${firmA}', '${people.biller.account}', false, '${a1}', 'in_force'),
  ('${firmB}', '${people.adminB.account}', true, NULL, 'in_force');
INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version) VALUES
  ('${firmA}', 'firm', NULL, 'viewing', true, 'in_force', 1),
  ('${firmA}', 'practice', '${a1}', 'viewing', true, 'in_force', 1),
  ('${firmA}', 'practice', '${a2}', 'viewing', false, 'in_force', 1);
INSERT INTO identity.session
  (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES
${Object.entries(people)
  .map(
    ([who, { account, firm, session }]) =>
      `('${session}', '${firm}', '${account}', decode('${hashOf(tokenOf(who))}', 'hex'),
        clock_timestamp() - interval '3 minutes', clock_timestamp() - interval '1 minute',
        clock_timestamp() - interval '2 minutes', 'active')`,
  )
  .join(', ')};
`;

/** Bootstrap, every migration, a key, and the people of two firms. */
function database(): string {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  server.sql(name, migrationsSql);
  server.sql(name, fixture);
  return name;
}

/** For the tests that change nothing but their own transaction. */
let shared: string;
before(() => {
  shared = database();
});

const as = <T>(role: string, name: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(name, role), work);
const application = <T>(name: string, work: (client: Client) => Promise<T>): Promise<T> =>
  as('rcm_application', name, work);

interface Principal {
  session_id: string;
  account_id: string;
  firm_id: string;
  firm_state: string;
  restricted_administration: boolean;
  every_practice: boolean;
  practices: string[];
  permissions: string[];
  marks: string[];
  abroad_firm: boolean;
  abroad_practices: string[];
  last_authenticated_at: Date;
}

/** What the opener answers for a token: the principal, or nothing. */
async function begin(client: Client, token: string | null): Promise<Principal | undefined> {
  const { rows } = await client.query<Principal>('SELECT * FROM platform.scope_begin($1)', [token]);
  assert.ok(rows.length <= 1);
  return rows[0];
}

/** In a transaction of its own: what a person's token opens. */
const opened = (name: string, who: Person): Promise<Principal | undefined> =>
  application(name, (client) => inTransaction(client, () => begin(client, tokenOf(who))));

/** The pairs of permission and mark, as `permission mark`. */
const held = (principal: Principal | undefined): string[] =>
  (principal?.permissions ?? []).map((name, index) => `${name} ${principal?.marks[index] ?? ''}`);

interface Scope {
  firm: string | null;
  account: string | null;
  all: boolean | null;
  practices: string[] | null;
  kind: string | null;
  origin: string | null;
  purpose: string | null;
  session: string | null;
}
async function scopeOf(client: Client): Promise<Scope> {
  const { rows } = await client.query<Scope>(
    `SELECT platform.scope_firm()::text AS firm, platform.scope_account()::text AS account,
            platform.scope_all() AS all, platform.scope_practices()::text[] AS practices,
            platform.scope_kind() AS kind, platform.scope_origin() AS origin,
            platform.scope_purpose() AS purpose, platform.scope_session()::text AS session`,
  );
  assert.ok(rows[0]);
  return rows[0];
}
const noScope: Scope = {
  firm: null,
  account: null,
  all: null,
  practices: null,
  kind: null,
  origin: null,
  purpose: null,
  session: null,
};
const has = async (client: Client, code: string): Promise<boolean | null> =>
  (await client.query<{ has: boolean | null }>('SELECT platform.scope_has($1) AS has', [code]))
    .rows[0]?.has ?? null;

/** The ids a role sees in a table, in order. */
const ids = async (client: Client, table: string, column = 'id'): Promise<string[]> =>
  (
    await client.query<{ id: string }>(
      `SELECT ${column}::text AS id FROM identity.${table} ORDER BY 1`,
    )
  ).rows.map(({ id }) => id);

test('opener: the principal is what the rows say at this moment [FR-P1-142]', async () => {
  const name = database();
  await application(name, async (client) => {
    await inTransaction(client, async () => {
      const principal = await begin(client, tokenOf('admin'));
      assert.ok(principal);
      const { last_authenticated_at: authenticated, ...rest } = principal;
      assert.deepEqual(rest, {
        session_id: people.admin.session,
        account_id: people.admin.account,
        firm_id: firmA,
        firm_state: 'active',
        restricted_administration: false,
        every_practice: true,
        practices: [],
        permissions: [
          'claim.read',
          'claim.read',
          'claim.work',
          'firm.location.manage',
          'practice.assign',
          'user.role.assign',
        ],
        marks: ['assigned', 'firm', 'assigned', 'firm', 'firm', 'firm'],
        abroad_firm: true,
        abroad_practices: [a1],
      });
      // Its own column: neither the start of the session nor its last input.
      assert.equal(
        authenticated.toISOString(),
        server.sql(
          name,
          `SELECT to_char(date_trunc('milliseconds', last_authenticated_at) AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             FROM identity.session WHERE id = '${people.admin.session}'`,
        ),
      );
      // And the scope of the transaction is that of this person: staff, a person, no purpose.
      assert.deepEqual(await scopeOf(client), {
        firm: firmA,
        account: people.admin.account,
        all: true,
        practices: [],
        kind: 'staff',
        origin: 'person',
        purpose: '',
        session: people.admin.session,
      });
      assert.equal(await has(client, 'user.role.assign'), true);
      assert.equal(await has(client, 'claim.audit'), false);
      // How far each reaches is signed beside the names: the one that two roles give is in both.
      assert.deepEqual(await permissionsOf(client), {
        held: 'claim.read,claim.work,firm.location.manage,practice.assign,user.role.assign',
        ofFirm: 'claim.read,firm.location.manage,practice.assign,user.role.assign',
        ofAssigned: 'claim.read,claim.work',
      });
    });
    await inTransaction(client, async () => {
      const principal = await begin(client, tokenOf('biller'));
      assert.deepEqual(held(principal), ['claim.read assigned', 'claim.work assigned']);
      assert.deepEqual([principal?.every_practice, principal?.practices], [false, [a1]]);
      const scope = await scopeOf(client);
      assert.deepEqual([scope.firm, scope.all, scope.practices], [firmA, false, [a1]]);
      assert.equal(await has(client, 'claim.work'), true);
      assert.equal(await has(client, 'user.role.assign'), false);
      assert.deepEqual(await permissionsOf(client), {
        held: 'claim.read,claim.work',
        ofFirm: '',
        ofAssigned: 'claim.read,claim.work',
      });
    });
    await inTransaction(client, async () => {
      const principal = await begin(client, tokenOf('adminB'));
      assert.deepEqual(
        [principal?.firm_id, principal?.abroad_firm, principal?.abroad_practices],
        [firmB, false, []],
      );
    });
  });

  // Nothing is kept from one request to the next: each change is read by the next opening.
  const admin = `account_id = '${people.admin.account}'`;
  const change = async (statement: string): Promise<Principal | undefined> => {
    server.sql(name, statement);
    return opened(name, 'admin');
  };
  assert.deepEqual(
    held(
      await change(
        `UPDATE identity.role_grant SET state = 'ended', ended_at = now()
          WHERE ${admin} AND role_code = 'biller'`,
      ),
    ),
    // The pair that both roles gave is still given by the other.
    [
      'claim.read firm',
      'claim.work assigned',
      'firm.location.manage firm',
      'practice.assign firm',
      'user.role.assign firm',
    ],
    'a grant that ended',
  );
  assert.deepEqual(
    held(
      await change(
        `UPDATE identity.permission SET state = 'withdrawn' WHERE name = 'practice.assign'`,
      ),
    ),
    [
      'claim.read firm',
      'claim.work assigned',
      'firm.location.manage firm',
      'user.role.assign firm',
    ],
    'a permission that was withdrawn',
  );
  assert.deepEqual(
    held(
      await change(`UPDATE identity.permission SET state = 'replaced' WHERE name = 'claim.read'`),
    ),
    ['claim.work assigned', 'firm.location.manage firm', 'user.role.assign firm'],
    'a permission that was replaced and has no version in force',
  );
  // A new version of the role is in force: it is the one that counts.
  server.sql(
    name,
    `UPDATE identity.role SET state = 'replaced' WHERE code = 'firm_administrator';
     WITH made AS (INSERT INTO identity.role (code, name, version, release, state)
                   VALUES ('firm_administrator', 'firm_administrator', 2, 'r2', 'in_force')
                   RETURNING id)
     INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT made.id, p.id, 'own', false FROM made, identity.permission p
      WHERE p.name = 'user.role.assign'`,
  );
  assert.deepEqual(held(await opened(name, 'admin')), ['user.role.assign own'], 'the role');
  // What the ended grant, the withdrawn permission and the older version gave is in no list.
  await application(name, (client) =>
    inTransaction(client, async () => {
      await begin(client, tokenOf('admin'));
      assert.deepEqual(await permissionsOf(client), {
        held: 'user.role.assign',
        ofFirm: '',
        ofAssigned: '',
      });
    }),
  );
  assert.deepEqual(
    held(await change(`UPDATE identity.role SET state = 'withdrawn' WHERE state = 'in_force'`)),
    [],
    'a role that was withdrawn',
  );

  const every = async (statement: string): Promise<unknown[]> => {
    const principal = await change(statement);
    return [principal?.every_practice, principal?.practices];
  };
  assert.deepEqual(
    await every(
      `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
       VALUES ('${firmA}', '${people.admin.account}', false, '${a2}', 'in_force'),
              ('${firmA}', '${people.admin.account}', false, '${a1}', 'in_force')`,
    ),
    [true, []],
    '"all" beside named practices is all',
  );
  assert.deepEqual(
    await every(
      `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now()
        WHERE ${admin} AND all_practices`,
    ),
    [false, [a1, a2]],
    '"all" ended: the named practices are what is left, in the order of their ids',
  );
  assert.deepEqual(
    await every(
      `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now() WHERE ${admin}`,
    ),
    [false, []],
    'every assignment ended',
  );

  const abroad = async (statement: string): Promise<unknown[]> => {
    const principal = await change(statement);
    return [principal?.abroad_firm, principal?.abroad_practices];
  };
  assert.deepEqual(
    await abroad(
      `UPDATE identity.location_setting SET allowed = true WHERE practice_id = '${a2}';
       UPDATE identity.location_setting SET version = version + 1 WHERE practice_id = '${a1}'`,
    ),
    [true, [a1, a2]],
    'a second practice allowed: in the order of their ids, not of the rows',
  );
  assert.deepEqual(
    await abroad(
      `UPDATE identity.location_setting SET state = 'replaced' WHERE level = 'practice' AND allowed;
       INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
       VALUES ('${firmA}', 'practice', '${a1}', 'release_and_save', true, 'in_force', 1)`,
    ),
    [true, []],
    'a practice row replaced; another matter is not viewing',
  );
  assert.deepEqual(
    await abroad(
      `UPDATE identity.location_setting SET state = 'replaced' WHERE level = 'firm';
       INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
       VALUES ('${firmA}', 'firm', NULL, 'viewing', false, 'in_force', 2)`,
    ),
    [false, []],
    'the firm turned it off',
  );
  assert.deepEqual(
    await abroad(
      `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
       VALUES ('${firmA}', 'practice', '${a2}', 'viewing', true, 'in_force', 3)`,
    ),
    [false, [a2]],
    'each row is reported as it stands: who reads them together is not the opener',
  );

  for (const state of ['setup', 'suspended_contract', 'suspended_security', 'leaving']) {
    const principal = await change(
      `UPDATE identity.firm SET state = '${state}', restricted_administration = true
        WHERE id = '${firmA}'`,
    );
    assert.deepEqual([principal?.firm_state, principal?.restricted_administration], [state, true]);
  }
});

test('opener: no assignment row is no practice, and "all" is only the explicit row [SR-P2-010]', async () => {
  await application(shared, async (client) => {
    await inTransaction(client, async () => {
      const principal = await begin(client, tokenOf('newcomer'));
      assert.deepEqual(
        [principal?.every_practice, principal?.practices, principal?.permissions],
        [false, [], []],
      );
      const scope = await scopeOf(client);
      assert.deepEqual([scope.firm, scope.all, scope.practices], [firmA, false, []]);
      assert.deepEqual(await ids(client, 'practice'), []);
      assert.deepEqual(await ids(client, 'firm'), [firmA]);
    });
  });
});

test('opener: a stored hash, a changed token and a token of another shape open nothing [SR-P1-008]', async () => {
  const token = tokenOf('admin');
  assert.match(token, /^[\w-]{43}$/);
  const hash = Buffer.from(hashOf(token), 'hex');
  const lastChanged = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
  const wrong: [string, string | null][] = [
    ['the stored hash in hex', hash.toString('hex')],
    // 43 characters like a token: it is hashed again, and that is no stored value.
    ['the stored hash in the writing of a token', hash.toString('base64url')],
    ['the last character changed', lastChanged],
    ['the first character changed', `${token.startsWith('A') ? 'B' : 'A'}${token.slice(1)}`],
    ['42 characters', token.slice(0, 42)],
    ['44 characters', `${token}A`],
    ['a character outside the alphabet', `${token.slice(0, 20)}+${token.slice(21)}`],
    ['a space before it', ` ${token.slice(1)}`],
    ['a line end after it', `${token.slice(0, 42)}\n`],
    ['a token nobody was given', tokenOf('nobody')],
    ['the empty text', ''],
    ['no token', null],
  ];
  await application(shared, async (client) => {
    await inTransaction(client, async () => {
      for (const [why, value] of wrong) {
        assert.equal(await begin(client, value), undefined, why);
        assert.deepEqual(await scopeOf(client), noScope, why);
        assert.deepEqual(await ids(client, 'firm'), [], why);
      }
      // Nothing was opened, so the transaction can still be: the token itself opens.
      assert.equal((await begin(client, token))?.account_id, people.admin.account);
    });
  });
});

test('opener: a session past either limit opens nothing, and nothing is written [FR-P1-021]', async () => {
  const name = database();
  const session = `id = '${people.admin.session}'`;
  /** The session as if its last input and its sign-in were that long ago. */
  const aged = (idle: string, old: string): Promise<Principal | undefined> => {
    server.sql(
      name,
      `UPDATE identity.session SET last_activity_at = clock_timestamp() - interval '${idle}',
              started_at = clock_timestamp() - interval '${old}' WHERE ${session}`,
    );
    return opened(name, 'admin');
  };
  const row = (): string =>
    server.sql(
      name,
      `SELECT state || ' ' || last_activity_at::text || ' ' || xmin::text FROM identity.session WHERE ${session}`,
    );

  assert.ok(await aged('14 minutes 50 seconds', '1 hour'), '14:50 without input');
  assert.equal(await aged('15 minutes 1 second', '1 hour'), undefined, '15:01 without input');
  assert.ok(await aged('1 second', '11 hours 59 minutes 50 seconds'), '11:59:50 after sign-in');
  assert.equal(await aged('1 second', '12 hours 1 second'), undefined, '12:00:01 after sign-in');
  assert.equal(await aged('16 minutes', '13 hours'), undefined, 'both');
  // Refusing wrote nothing: the row is as the test left it, and ending it is another's work.
  const before = row();
  assert.equal(await opened(name, 'admin'), undefined);
  assert.equal(row(), before);
  assert.match(before, /^active /);

  // By the clock, not by the start of the transaction: one that was begun inside the limit
  // and asks after it is refused.
  server.sql(
    name,
    `UPDATE identity.session SET started_at = clock_timestamp() - interval '1 hour',
            last_activity_at = clock_timestamp() - interval '14 minutes 58 seconds' WHERE ${session}`,
  );
  await application(name, async (client) => {
    await inTransaction(client, async () => {
      await client.query('SELECT pg_sleep(3)');
      assert.equal(await begin(client, tokenOf('admin')), undefined);
      const { rows } = await client.query<{ assigned: string | null }>(
        'SELECT pg_current_xact_id_if_assigned()::text AS assigned',
      );
      assert.equal(rows[0]?.assigned, null, 'a refusal writes nothing');
    });
  });

  // A time that has not come would stretch both limits. Half a minute is a clock that was
  // set back, not a session of the future.
  assert.ok(await aged('-30 seconds', '1 minute'), 'input half a minute ahead');
  assert.equal(await aged('-2 minutes', '1 minute'), undefined, 'input two minutes ahead');
  assert.equal(await aged('-10 years', '1 minute'), undefined, 'input ten years ahead');

  // The whole hash: a stored one that differs in its first or its last bit is another.
  assert.ok(await aged('1 second', '1 minute'));
  for (const byte of [0, 31]) {
    const flip = `UPDATE identity.session
      SET identifier_hash = set_byte(identifier_hash, ${String(byte)}, get_byte(identifier_hash, ${String(byte)}) # 1)
      WHERE ${session}`;
    server.sql(name, flip);
    assert.equal(await opened(name, 'admin'), undefined, `byte ${String(byte)} of the hash`);
    server.sql(name, flip);
    assert.ok(await opened(name, 'admin'));
  }

  // One token is one session: a hash that two firms hold opens neither, whatever the
  // state of the other row.
  server.sql(
    name,
    `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at,
                                   last_authenticated_at, state, ended_at, end_cause)
     SELECT '${firmB}', '${people.adminB.account}', identifier_hash, started_at, last_activity_at,
            last_authenticated_at, 'ended', now(), 'signed_out'
       FROM identity.session WHERE ${session}`,
  );
  assert.equal(await opened(name, 'admin'), undefined, 'a hash that another firm holds too');
  server.sql(name, `DELETE FROM identity.session WHERE firm_id = '${firmB}' AND state = 'ended'`);
  assert.ok(await opened(name, 'admin'));

  server.sql(
    name,
    `UPDATE identity.session SET state = 'ended', ended_at = now(), end_cause = 'signed_out' WHERE ${session}`,
  );
  assert.equal(await opened(name, 'admin'), undefined, 'a session that was ended');
});

test('opener: only a firm user opens under the application role [ADR-004]', async () => {
  const name = database();
  assert.ok(await opened(name, 'biller'));
  assert.equal(await opened(name, 'client'), undefined, 'a client user');
  assert.equal(await opened(name, 'restored'), undefined, 'a restoration account');

  const account = `id = '${people.biller.account}'`;
  for (const state of ['suspended', 'disabled', 'frozen', 'deactivated']) {
    server.sql(name, `UPDATE identity.account SET state = '${state}' WHERE ${account}`);
    assert.equal(await opened(name, 'biller'), undefined, `an account that is ${state}`);
  }
  server.sql(name, `UPDATE identity.account SET state = 'active' WHERE ${account}`);
  assert.ok(await opened(name, 'biller'));

  server.sql(
    name,
    `UPDATE identity.firm SET state = 'closed', restricted_administration = NULL WHERE id = '${firmA}'`,
  );
  assert.equal(await opened(name, 'biller'), undefined, 'a firm that is closed');
  assert.equal(await opened(name, 'admin'), undefined);
  assert.equal((await opened(name, 'adminB'))?.firm_id, firmB, 'the other firm is not touched');
});

test('opener: a second opening and an opening after a write are refused [ADR-002]', async () => {
  const open = (who: string): { text: string; values: unknown[] } => ({
    text: 'SELECT * FROM platform.scope_begin($1)',
    values: [tokenOf(who)],
  });
  await application(shared, async (client) => {
    await inTransaction(client, async () => {
      assert.equal(await attempt(client, open('admin')), 1);
      assert.equal(await attempt(client, open('admin')), alreadyUnderWay, 'the same session');
      assert.equal(await attempt(client, open('adminB')), alreadyUnderWay, 'another firm');
      assert.equal(await attempt(client, open('nobody')), alreadyUnderWay, 'no session at all');
      assert.equal((await scopeOf(client)).firm, firmA, 'the first scope stands');
    });
    await inTransaction(client, async () => {
      // Whatever gives the transaction its identifier: a write does.
      await client.query('SELECT pg_current_xact_id()');
      assert.equal(await attempt(client, open('admin')), alreadyUnderWay, 'after a write');
      assert.equal(await attempt(client, open('nobody')), alreadyUnderWay);
      assert.equal(
        await attempt(client, { text: open('admin').text, values: ['not a token'] }),
        alreadyUnderWay,
        'whatever the token is',
      );
      assert.deepEqual(await scopeOf(client), noScope);
    });

    // Before anything is read: while another holds the table of sessions, the refusal
    // comes at once. An opener that read first would wait and be told so.
    await connected(server.url(shared), async (holder) => {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE identity.session IN ACCESS EXCLUSIVE MODE');
      try {
        await inTransaction(client, async () => {
          await client.query('SELECT pg_current_xact_id()');
          assert.equal(await attempt(client, open('admin')), alreadyUnderWay, 'the table held');
        });
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        assert.equal(await attempt(client, open('admin')), alreadyUnderWay, 'the table held');
        await client.query('ROLLBACK');
      } finally {
        await holder.query('ROLLBACK');
      }
    });
    // Only where each statement reads what is committed now. A transaction of another
    // level reads the rows as they were at its first statement, and a user who was
    // removed since would still open.
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      await client.query(`BEGIN ISOLATION LEVEL ${level}`);
      try {
        assert.equal(await attempt(client, open('admin')), alreadyUnderWay, level);
        await client.query('SELECT FROM identity.role_key');
        assert.equal(await attempt(client, open('admin')), alreadyUnderWay, `${level}, late`);
        assert.deepEqual(await scopeOf(client), noScope);
      } finally {
        await client.query('ROLLBACK');
      }
    }
    await client.query(`SET default_transaction_isolation = 'repeatable read'`);
    await inTransaction(client, async () => {
      assert.equal(await attempt(client, open('admin')), alreadyUnderWay, 'the level by default');
    });
    await client.query('RESET default_transaction_isolation');

    // The next transaction on the connection opens.
    await inTransaction(client, async () => {
      assert.equal(await attempt(client, open('adminB')), 1);
      assert.equal((await scopeOf(client)).firm, firmB);
    });
  });
});

test('opener: no runtime role reads or writes a session [ADR-004]', async () => {
  const opener = functions.find(({ name }) => name === 'platform.scope_begin');
  assert.deepEqual(
    [opener?.arguments, opener?.execute, opener?.definer, opener?.owner],
    [['text'], ['rcm_application'], true, 'rcm_owner_scope'],
  );
  for (const role of ['rcm_emergency', 'rcm_migration']) {
    await as(role, shared, async (client) => {
      await client.query('SET default_transaction_read_only = off');
      await inTransaction(client, async () => {
        assert.equal(
          await attempt(client, {
            text: 'SELECT * FROM platform.scope_begin($1)',
            values: [tokenOf('admin')],
          }),
          notPermitted,
          role,
        );
      });
    });
  }
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await as(role, shared, async (client) => {
      await client.query('SET default_transaction_read_only = off');
      await inTransaction(client, async () => {
        if (role === 'rcm_application') await begin(client, tokenOf('admin'));
        for (const statement of [
          'SELECT FROM identity.session',
          'SELECT id FROM identity.session',
          'SELECT identifier_hash FROM identity.session',
          `UPDATE identity.session SET state = 'active'`,
          `UPDATE identity.session SET last_activity_at = now()`,
          'DELETE FROM identity.session',
          'TRUNCATE identity.session',
          `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
           VALUES ('${firmA}', '${people.admin.account}', sha256('x'), now(), now(), now(), 'active')`,
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
        }
      });
    });
  }
});

test('tables: the scope owner reads the opener’s columns and no other [ADR-002]', async () => {
  const name = database();
  const asScopeOwner = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
    connected(server.url(name), (client) =>
      inTransaction(client, async () => {
        await client.query('SET LOCAL ROLE rcm_owner_scope');
        return work(client);
      }),
    );
  await asScopeOwner(async (client) => {
    // Every row of what its line names, before any scope exists.
    assert.equal(await attempt(client, 'SELECT id, identifier_hash FROM identity.session'), 6);
    assert.equal(await attempt(client, 'SELECT id, kind, state FROM identity.account'), 6);
    assert.equal(await attempt(client, 'SELECT id, state, time_zone FROM identity.firm'), 2);
    assert.equal(await attempt(client, 'SELECT role_code FROM identity.role_grant'), 5);
    for (const statement of [
      'SELECT ended_at FROM identity.session',
      'SELECT * FROM identity.session',
      'SELECT version FROM identity.account',
      'SELECT created_at FROM identity.firm',
      'SELECT given_at FROM identity.role_grant',
      'SELECT id FROM identity.practice_assignment',
      'SELECT in_force_from FROM identity.location_setting',
      'SELECT version FROM identity.practice',
      `UPDATE identity.session SET state = 'ended'`,
      'DELETE FROM identity.session',
      `UPDATE identity.account SET state = 'active'`,
      `UPDATE identity.role_grant SET state = 'in_force'`,
      `INSERT INTO identity.permission_key (name, permission_group) VALUES ('a.b', 'own')`,
    ]) {
      assert.equal(await attempt(client, statement), notPermitted, statement);
    }
  });
  // The lines themselves: the owner, the table and the columns, as the declarations say.
  assert.deepEqual(
    tables
      .filter(({ name: table }) => table.startsWith('identity.'))
      .flatMap(({ name: table, ownerReads = [] }) =>
        ownerReads.map(({ owner, columns }) => `${table} ${owner} ${String(columns)}`),
      ),
    [
      'identity.firm rcm_owner_scope id,state,restricted_administration,time_zone,idle_limit_minutes',
      'identity.firm rcm_owner_session id,idle_limit_minutes',
      'identity.firm rcm_owner_access id,state',
      'identity.practice rcm_owner_scope id,firm_id,state',
      'identity.practice rcm_owner_audit id,firm_id',
      'identity.practice rcm_owner_queue id,firm_id',
      'identity.practice rcm_owner_access id,firm_id',
      'identity.account rcm_owner_scope id,firm_id,kind,state',
      'identity.account rcm_owner_session id,firm_id',
      'identity.account rcm_owner_access id,firm_id,kind,state',
      'identity.account rcm_owner_notice id,firm_id,kind,state',
      'identity.session rcm_owner_scope id,firm_id,account_id,identifier_hash,started_at,last_activity_at,last_authenticated_at,state',
      'identity.session rcm_owner_session id,firm_id,account_id,started_at,last_activity_at,last_authenticated_at,state,sign_in_method,device_type,approximate_location',
      'identity.passkey rcm_owner_scope id,firm_id,account_id,credential_identifier',
      'identity.passkey rcm_owner_session id,firm_id,account_id,public_key,signature_count,backup_eligible,version',
      'identity.permission_key rcm_owner_scope all',
      'identity.permission rcm_owner_scope all',
      'identity.permission rcm_owner_access id,state,second_person',
      'identity.role_key rcm_owner_scope all',
      'identity.role_key rcm_owner_access code,side',
      'identity.role rcm_owner_scope all',
      'identity.role rcm_owner_access id,code,release,state',
      'identity.role_permission rcm_owner_scope all',
      'identity.role_permission rcm_owner_access role_id,permission_id,second_person',
      'identity.role_grant rcm_owner_scope firm_id,account_id,account_kind,role_code,role_side,state',
      'identity.role_grant rcm_owner_audit firm_id,account_id,role_code,state',
      'identity.role_grant rcm_owner_access id,firm_id,account_id,role_code,state,version',
      'identity.role_grant rcm_owner_notice firm_id,account_id,role_code,state',
      'identity.practice_assignment rcm_owner_scope firm_id,account_id,all_practices,practice_id,state',
      'identity.practice_assignment rcm_owner_access id,firm_id,account_id,all_practices,practice_id,state,version',
      'identity.invitation rcm_owner_access id,firm_id,email_address,state,expires_at,invited_at,version',
      'identity.invitation rcm_owner_scope token_hash',
      'identity.location_setting rcm_owner_scope firm_id,level,practice_id,matter,allowed,state',
      // The queue is written by functions of its owner, and the scope of a job is read.
      'identity.job rcm_owner_queue all',
      'identity.job rcm_owner_scope all',
      'identity.job rcm_owner_audit id,firm_id,started_by',
      'identity.job_practice rcm_owner_queue all',
      'identity.job_practice rcm_owner_scope firm_id,job_id,practice_id',
      'identity.platform_job rcm_owner_queue all',
      'identity.platform_job rcm_owner_scope all',
    ],
  );

  // An owner without its policy reads nothing, and its function opens nothing.
  server.sql(name, 'DROP POLICY rcm_owner_scope_select ON identity.session');
  await asScopeOwner(async (client) => {
    assert.equal(await attempt(client, 'SELECT id FROM identity.session'), 0);
  });
  assert.equal(await opened(name, 'admin'), undefined);
});

test('isolation: each core table shows a firm its own rows only [FR-P2-001]', async () => {
  const rowsOf = (firm: string, table: string, column = 'id'): string[] =>
    server
      .sql(
        shared,
        `SELECT coalesce(string_agg(${column}::text, ',' ORDER BY ${column}::text), '')
           FROM identity.${table} WHERE firm_id = '${firm}'`,
      )
      .split(',')
      .filter((id) => id !== '');
  await application(shared, async (client) => {
    const sees = async (): Promise<Record<string, string[]>> =>
      Object.fromEntries(
        await Promise.all(
          customerTables.map(async (table) => [table, await ids(client, table)] as const),
        ),
      );
    const none = Object.fromEntries(customerTables.map((table) => [table, []]));

    await inTransaction(client, async () => {
      assert.deepEqual(await sees(), none, 'no scope');
      // The shipped lists are the same for everybody.
      for (const list of lists) {
        const { rows } = await client.query(`SELECT FROM identity.${list}`);
        assert.ok(rows.length > 0, list);
      }
    });

    const firms = [
      { who: 'admin', firm: firmA, other: firmB, practices: [a1, a2] },
      { who: 'adminB', firm: firmB, other: firmA, practices: [b1, b2] },
    ] as const;
    for (const { who, firm, other, practices } of firms) {
      await inTransaction(client, async () => {
        await begin(client, tokenOf(who));
        assert.deepEqual(
          await sees(),
          {
            firm: [firm],
            practice: practices,
            // A user's own row, whatever the user may do.
            account: [people[who].account],
            role_grant: rowsOf(firm, 'role_grant'),
            practice_assignment: rowsOf(firm, 'practice_assignment'),
            location_setting: rowsOf(firm, 'location_setting'),
          },
          who,
        );
        // Asked for by name, a row of the other firm is not there.
        for (const table of customerTables) {
          const column = table === 'firm' ? 'id' : 'firm_id';
          const { rows } = await client.query(
            `SELECT FROM identity.${table} WHERE ${column} = $1`,
            [other],
          );
          assert.equal(rows.length, 0, `${who}: ${table} of the other firm`);
        }
      });
    }
    assert.ok(rowsOf(firmA, 'role_grant').length > rowsOf(firmB, 'role_grant').length);
    assert.equal(rowsOf(firmA, 'location_setting').length, 3);

    // Inside one firm: a practice the user is not assigned to, another user's row, and
    // the firm's rows that ask for a permission the user does not hold.
    await inTransaction(client, async () => {
      await begin(client, tokenOf('biller'));
      assert.deepEqual(await sees(), {
        firm: [firmA],
        practice: [a1],
        account: [people.biller.account],
        role_grant: [],
        practice_assignment: [],
        location_setting: [],
      });
    });
  });
});

test('isolation: a permission of administration reads no further than its mark reaches [FR-P2-022, SR-P2-014, SR-P2-057]', async () => {
  const name = database();
  const { newcomer, biller, admin } = people;
  server.sql(
    name,
    `INSERT INTO identity.role_key (code, side) VALUES ('narrow', 'firm');
     INSERT INTO identity.role (code, name, version, release, state) VALUES ('narrow', 'narrow', 1, 'r1', 'in_force');
     INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p
      WHERE r.code = 'narrow' AND p.name IN ('user.role.assign', 'practice.assign', 'firm.location.manage');
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     VALUES ('${firmA}', '${newcomer.account}', 'firm_user', 'narrow', 'firm', 'in_force');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${newcomer.account}', false, '${a2}', 'in_force'),
            ('${firmA}', '${biller.account}', false, '${a2}', 'in_force')`,
  );
  /** The rows of the three tables, each by what it is of. */
  const seen = (): Promise<Record<string, string[]>> =>
    application(name, (client) =>
      inTransaction(client, async () => {
        assert.ok(await begin(client, tokenOf('newcomer')));
        const { rows } = await client.query<{ of: string; row: string }>(
          `SELECT 'grants' AS of, account_id || ' ' || role_code AS row FROM identity.role_grant
           UNION ALL SELECT 'assignments', account_id || ' ' || coalesce(practice_id::text, 'all') FROM identity.practice_assignment
           UNION ALL SELECT 'settings', coalesce(practice_id::text, 'firm') FROM identity.location_setting
           ORDER BY 1, 2`,
        );
        return Object.fromEntries(
          ['grants', 'assignments', 'settings'].map((table) => [
            table,
            rows.filter(({ of }) => of === table).map(({ row }) => row),
          ]),
        );
      }),
    );
  // A grant is of no practice: a mark of practices reaches none.
  assert.deepEqual(await seen(), {
    grants: [],
    assignments: [`${biller.account} ${a2}`, `${newcomer.account} ${a2}`],
    settings: [a2],
  });
  // With every practice, still nothing that is of the firm as a whole.
  server.sql(
    name,
    `UPDATE identity.practice_assignment SET all_practices = true, practice_id = NULL
      WHERE account_id = '${newcomer.account}'`,
  );
  assert.deepEqual(await seen(), {
    grants: [],
    assignments: [`${biller.account} ${a1}`, `${biller.account} ${a2}`],
    settings: [a1, a2],
  });
  const markAll = (mark: string): string =>
    server.sql(
      name,
      `UPDATE identity.role_permission SET scope_mark = '${mark}'
        WHERE role_id = (SELECT id FROM identity.role WHERE code = 'narrow')`,
    );
  for (const mark of ['team', 'own']) {
    markAll(mark);
    assert.deepEqual(await seen(), { grants: [], assignments: [], settings: [] }, mark);
  }
  markAll('firm');
  assert.deepEqual(await seen(), {
    grants: [
      `${admin.account} biller`,
      `${admin.account} firm_administrator`,
      `${biller.account} biller`,
      `${people.client.account} client_user`,
      `${newcomer.account} narrow`,
    ].sort(),
    assignments: [
      `${admin.account} all`,
      `${biller.account} ${a1}`,
      `${biller.account} ${a2}`,
      `${newcomer.account} all`,
    ].sort(),
    settings: [a1, a2, 'firm'],
  });
});

test('isolation: each mark over each set of practices reads the rows written here, and the scope is asked once a statement [FR-P2-022, SR-P2-014, SR-P2-057, NF-P2-06]', async () => {
  const name = database();
  const a3 = uuid('a3');
  const { admin, biller, adminB } = people;
  // In both tables a row of the firm and one of each practice, in both firms.
  server.sql(
    name,
    `${openerSql}
     INSERT INTO identity.practice (id, firm_id, state) VALUES ('${a3}', '${firmA}', 'active');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${biller.account}', false, '${a2}', 'in_force'),
            ('${firmA}', '${biller.account}', false, '${a3}', 'in_force'),
            ('${firmB}', '${adminB.account}', false, '${b1}', 'in_force');
     INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
     VALUES ('${firmA}', 'practice', '${a3}', 'viewing', true, 'in_force', 1),
            ('${firmB}', 'firm', NULL, 'viewing', true, 'in_force', 1),
            ('${firmB}', 'practice', '${b1}', 'viewing', true, 'in_force', 1)`,
  );
  const every = { all: true, practices: [] };
  const sets = {
    none: { practices: [] },
    two: { practices: [a1, a2] },
    every,
    foreign: { practices: [b1] },
  };
  const wholeFirm = ['firm', a1, a2, a3].sort();
  const nothing = { none: [], two: [], every: [], foreign: [] };
  const expected: Record<string, Record<keyof typeof sets, string[]>> = {
    firm: { none: wholeFirm, two: wholeFirm, every: wholeFirm, foreign: wholeFirm },
    assigned: { none: [], two: [a1, a2], every: [a1, a2, a3], foreign: [] },
    team: nothing,
    own: nothing,
    // The permission is not held at all.
    none: nothing,
  };
  const asked = {
    practice_assignment: 'practice.assign',
    location_setting: 'firm.location.manage',
  };
  await application(name, async (client) => {
    for (const [table, permission] of Object.entries(asked)) {
      for (const [mark, bySet] of Object.entries(expected)) {
        for (const set of Object.keys(sets) as (keyof typeof sets)[]) {
          await inTransaction(client, async () => {
            const held = mark === 'none' ? {} : { permissions: [permission], marks: [mark] };
            await client.query(
              opens({ firm: firmA, account: admin.account, ...sets[set], ...held }),
            );
            const { rows } = await client.query<{ of: string }>(
              `SELECT coalesce(practice_id::text, 'firm') AS of FROM identity.${table} ORDER BY 1`,
            );
            assert.deepEqual(
              rows.map(({ of }) => of),
              bySet[set],
              `${table}: ${mark}, ${set}`,
            );
            // The scan compares with what was asked before it, and asks nothing for a row.
            const { rows: told } = await client.query<{ 'QUERY PLAN': string }>(
              `EXPLAIN (ANALYZE, VERBOSE, COSTS OFF, TIMING OFF, SUMMARY OFF, BUFFERS OFF) SELECT FROM identity.${table}`,
            );
            const plan = told.map((line) => line['QUERY PLAN']);
            const conditions = plan.filter((line) =>
              /^\s*(?:Filter|Index Cond|Recheck Cond):/.test(line),
            );
            assert.ok(conditions.length > 0, plan.join('\n'));
            for (const line of conditions) assert.doesNotMatch(line, /scope_/, plan.join('\n'));
            assert.ok(plan.some((line) => line.includes('InitPlan')));
            for (const line of plan.filter(
              (one) => one.includes('Result') && one.includes('loops='),
            )) {
              assert.match(line, /loops=1\)/, plan.join('\n'));
            }
          });
        }
      }
    }
  });
});

test('isolation: no runtime role writes a core table [ADR-003]', async () => {
  // The jobs are here for what they declare; that nobody reads them either is in jobs.test.ts.
  // And who reads an invitation is in invitation.test.ts.
  const all = [
    ...[...customerTables, 'invitation', 'session', 'passkey', ...lists],
    ...['job', 'job_practice', 'platform_job'],
  ];
  /** A column every row has, where the table has no state. */
  const columnOf: Record<string, string> = {
    permission_key: 'name',
    role_key: 'code',
    role_permission: 'scope_mark',
    job_practice: 'job_id',
    passkey: 'version',
  };
  assert.deepEqual(
    all.map((table) => `identity.${table}`).sort(),
    tables
      .map(({ name }) => name)
      .filter((name) => name.startsWith('identity.'))
      .sort(),
  );
  // What the declarations say of each table beyond its rights: its class, whether a firm
  // takes it along, what erases it, its place in the lock order, and what is secret.
  assert.deepEqual(
    tables
      .filter(({ name }) => name.startsWith('identity.'))
      .map((table) =>
        [
          table.name.slice('identity.'.length),
          table.dataClass,
          table.export === true ? 'exported' : 'kept here',
          'with' in table.erase ? 'erased with the firm' : 'stays',
          table.lockPlace
            ? `${String(table.lockPlace.place)}/${String(table.lockPlace.within)}`
            : '-',
          Object.entries(table.text)
            .filter(([, kind]) => kind === 'secret')
            .map(([column]) => column)
            .join(),
        ].join(' '),
      ),
    [
      'firm C3 exported stays 1/0 ',
      'practice C3 exported erased with the firm 1/2 ',
      'account C3 exported erased with the firm 1/3 ',
      'session C3 kept here erased with the firm 7/5 identifier_hash,device_hash',
      'passkey C3 kept here erased with the firm 7/4 ',
      'permission_key C2 kept here stays - ',
      'permission C2 kept here stays - ',
      'role_key C2 kept here stays - ',
      'role C2 kept here stays - ',
      'role_permission C2 kept here stays - ',
      'role_grant C3 exported erased with the firm - ',
      'practice_assignment C3 exported erased with the firm - ',
      'invitation C3 exported erased with the firm - token_hash,code_hash',
      'location_setting C3 exported erased with the firm - ',
      'job C3 kept here erased with the firm 8/0 ',
      'job_practice C3 kept here erased with the firm - ',
      'platform_job C3 kept here erased with the firm 8/1 ',
    ],
  );
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await as(role, shared, async (client) => {
      await client.query('SET default_transaction_read_only = off');
      await inTransaction(client, async () => {
        if (role === 'rcm_application') await begin(client, tokenOf('admin'));
        for (const table of all) {
          const column = columnOf[table] ?? 'state';
          for (const statement of [
            `INSERT INTO identity.${table} DEFAULT VALUES`,
            `UPDATE identity.${table} SET ${column} = ${column}`,
            `DELETE FROM identity.${table}`,
            `TRUNCATE identity.${table}`,
            // The role that reads in an emergency has no opener yet, and so no right here.
            ...(role === 'rcm_emergency' ? [`SELECT FROM identity.${table}`] : []),
          ]) {
            assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
          }
        }
      });
    });
  }
});

test('isolation: a row cannot point at a row of another firm [SR-P2-012]', async () => {
  const name = database();
  await connected(server.url(name), (client) =>
    inTransaction(client, async () => {
      const { admin, adminB } = people;
      const refused: [string, string, string][] = [
        [
          'an assignment that names a practice of another firm',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${admin.account}', false, '${b1}', 'in_force')`,
          noSuchRow,
        ],
        [
          'an assignment in a firm for an account of another',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmB}', '${admin.account}', false, '${b1}', 'in_force')`,
          noSuchRow,
        ],
        [
          'a grant in a firm for an account of another',
          `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
           VALUES ('${firmB}', '${admin.account}', 'firm_user', 'biller', 'firm', 'in_force')`,
          noSuchRow,
        ],
        [
          'a session in a firm for an account of another',
          `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
           VALUES ('${firmA}', '${adminB.account}', sha256('invented'), now(), now(), now(), 'active')`,
          noSuchRow,
        ],
        [
          'a location setting for a practice of another firm',
          `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
           VALUES ('${firmA}', 'practice', '${b2}', 'viewing', true, 'in_force', 1)`,
          noSuchRow,
        ],
        [
          'a practice of a firm that does not exist',
          `INSERT INTO identity.practice (firm_id, state) VALUES ('${uuid('ff')}', 'active')`,
          noSuchRow,
        ],
        [
          'a grant of the client side to a firm user',
          `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
           VALUES ('${firmA}', '${admin.account}', 'firm_user', 'client_user', 'client', 'in_force')`,
          notAllowed,
        ],
        [
          'a grant that states another kind than the account has',
          `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
           VALUES ('${firmA}', '${admin.account}', 'client_user', 'client_user', 'client', 'in_force')`,
          noSuchRow,
        ],
        [
          '"all" beside a named practice in one row',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${people.newcomer.account}', true, '${a1}', 'in_force')`,
          notAllowed,
        ],
        [
          'a closed firm that still has a mark',
          `UPDATE identity.firm SET state = 'closed' WHERE id = '${firmB}'`,
          notAllowed,
        ],
        [
          'a hash that is not 32 bytes',
          `UPDATE identity.session SET identifier_hash = decode('00', 'hex')`,
          notAllowed,
        ],
        // One of each at a time.
        [
          'a second version of a role in force',
          `INSERT INTO identity.role (code, name, version, release, state)
           VALUES ('biller', 'biller', 2, 'r2', 'in_force')`,
          alreadyThere,
        ],
        [
          'a second version of a permission in force',
          `INSERT INTO identity.permission
             (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
           VALUES ('claim.read', 'invented', 'read', 'C3', 'yes', 'firm', false, 'r2', 'in_force')`,
          alreadyThere,
        ],
        [
          'a second mark for one permission of one role',
          `INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
           SELECT role_id, permission_id, 'own', false FROM identity.role_permission LIMIT 1`,
          alreadyThere,
        ],
        [
          'a practice assigned twice',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${people.biller.account}', false, '${a1}', 'in_force')`,
          alreadyThere,
        ],
        [
          '"all" given twice',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${admin.account}', true, NULL, 'in_force')`,
          alreadyThere,
        ],
        [
          'a second setting of the firm for one matter, where the practice is null',
          `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
           VALUES ('${firmA}', 'firm', NULL, 'viewing', false, 'in_force', 2)`,
          alreadyThere,
        ],
        [
          'a hash twice in one firm',
          `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
           SELECT firm_id, account_id, identifier_hash, now(), now(), now(), 'active'
             FROM identity.session WHERE id = '${admin.session}'`,
          alreadyThere,
        ],
        // The opener does not test the side of a grant: the table does.
        [
          'a role of the client side stated as one of the firm side',
          `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
           VALUES ('${firmA}', '${admin.account}', 'firm_user', 'client_user', 'firm', 'in_force')`,
          noSuchRow,
        ],
        [
          'practices assigned to a client user',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${people.client.account}', false, '${a1}', 'in_force')`,
          noSuchRow,
        ],
        [
          'an assignment that states the kind of a client user',
          `INSERT INTO identity.practice_assignment (firm_id, account_id, account_kind, all_practices, practice_id, state)
           VALUES ('${firmA}', '${people.client.account}', 'client_user', false, '${a1}', 'in_force')`,
          notAllowed,
        ],
        [
          'a level that is none',
          `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
           VALUES ('${firmA}', 'region', NULL, 'viewing', true, 'replaced', 9)`,
          notAllowed,
        ],
        [
          'a matter that is none',
          `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
           VALUES ('${firmA}', 'practice', '${a1}', 'printing', true, 'replaced', 9)`,
          notAllowed,
        ],
        [
          'release and save for the firm as a whole',
          `INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
           VALUES ('${firmA}', 'firm', NULL, 'release_and_save', true, 'replaced', 9)`,
          notAllowed,
        ],
        [
          'a session ended without its time',
          `UPDATE identity.session SET state = 'ended', end_cause = 'signed_out' WHERE id = '${admin.session}'`,
          notAllowed,
        ],
        [
          'a grant ended without its time',
          `UPDATE identity.role_grant SET state = 'ended' WHERE account_id = '${admin.account}'`,
          notAllowed,
        ],
        [
          'an assignment ended without its time',
          `UPDATE identity.practice_assignment SET state = 'ended' WHERE account_id = '${admin.account}'`,
          notAllowed,
        ],
        [
          'a session without an end of its limits',
          `UPDATE identity.session SET started_at = 'infinity', last_activity_at = 'infinity'
            WHERE id = '${admin.session}'`,
          notAllowed,
        ],
        [
          'a session whose last input is before its start',
          `UPDATE identity.session SET last_activity_at = started_at - interval '1 second'
            WHERE id = '${admin.session}'`,
          notAllowed,
        ],
        // The writer of the scope takes a code that begins with a letter: so does the list.
        [
          'a permission whose name begins with another sign than a letter',
          `INSERT INTO identity.permission_key (name, permission_group) VALUES ('_claim.read', 'read')`,
          notAllowed,
        ],
      ];
      for (const [why, statement, code] of refused) {
        assert.equal(await attempt(client, statement), code, why);
      }
      // The pair: the same rows inside one firm are taken.
      assert.equal(
        await attempt(
          client,
          `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
           VALUES ('${firmA}', '${people.newcomer.account}', false, '${a2}', 'in_force')`,
        ),
        1,
      );
    }),
  );
});

test('opener: the cost of an opening is printed', async (t) => {
  const name = database();
  // A principal of full size: 253 permissions and 500 practices, each by its own row.
  server.sql(
    name,
    `INSERT INTO identity.permission_key (name, permission_group)
     SELECT 'area_' || translate(n::text, '0123456789', 'abcdefghij') || '.act', 'read'
       FROM generate_series(1, 251) n;
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
     SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force'
       FROM identity.permission_key WHERE name LIKE 'area%';
     INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p
      WHERE r.code = 'biller' AND p.name LIKE 'area%';
     INSERT INTO identity.practice (id, firm_id, state)
     SELECT ('0193a000-0000-7000-9000-' || lpad(n::text, 12, '0'))::uuid, '${firmA}', 'active'
       FROM generate_series(1, 500) n;
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     SELECT firm_id, '${people.newcomer.account}', false, id, 'in_force'
       FROM identity.practice WHERE id::text LIKE '0193a000-0000-7000-9000-%';
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     VALUES ('${firmA}', '${people.newcomer.account}', 'firm_user', 'biller', 'firm', 'in_force');
     ANALYZE`,
  );
  const runs = 200;
  await application(name, async (client) => {
    const timed = async (who: Person, more = ''): Promise<number> => {
      const started = process.hrtime.bigint();
      for (let run = 0; run < runs; run += 1) {
        await client.query('BEGIN');
        const principal = await begin(client, tokenOf(who));
        if (more !== '') await client.query(more);
        await client.query('ROLLBACK');
        assert.ok(principal);
      }
      return Number(process.hrtime.bigint() - started) / runs / 1e6;
    };
    const principal = await inTransaction(client, () => begin(client, tokenOf('newcomer')));
    assert.deepEqual([principal?.permissions.length, principal?.practices.length], [253, 500]);
    const empty = async (): Promise<number> => {
      const started = process.hrtime.bigint();
      for (let run = 0; run < runs; run += 1) {
        await client.query('BEGIN');
        await client.query('SELECT 1');
        await client.query('ROLLBACK');
      }
      return Number(process.hrtime.bigint() - started) / runs / 1e6;
    };
    await timed('biller');
    const [base, small, full, read] = [
      await empty(),
      await timed('biller'),
      await timed('newcomer'),
      await timed('newcomer', 'SELECT count(*) FROM identity.practice'),
    ];
    t.diagnostic(
      `one opening, over an empty transaction of ${base.toFixed(2)} ms: ` +
        `${(small - base).toFixed(2)} ms for 2 permissions and 1 practice, ` +
        `${(full - base).toFixed(2)} ms for 253 and 500; ` +
        `reading 500 practices under that scope adds ${(read - full).toFixed(2)} ms`,
    );
  });
});
