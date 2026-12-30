import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { kinds, openerSql, opens, origins, type Stated } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const owner = 'rcm_owner_access';
const permission = 'user.invite';
const notPermitted = '42501';
const open = '23505 invitation_open';
const limit = '23514 limit';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
/** Two who invite in the first firm, and one in the second. */
const [admin, second, adminB] = [uuid('c1'), uuid('c2'), uuid('e1')];
const nobody = uuid('ff');
/**
 * The day of one begins ten hours after that of the server's zone, and the day of the other four
 * or five: neither begins with it, nor with each other, whatever the time of a run.
 */
const zones = { [firmA]: 'Pacific/Honolulu', [firmB]: 'America/New_York' };

/** Roles of a firm that anybody gives, that two give, that a release withdrew; and of others. */
const sides: Record<string, string> = {
  coder: 'firm',
  signer: 'firm',
  firm_administrator: 'firm',
  gone: 'firm',
  replaced: 'firm',
  client_user: 'client',
  support: 'operator',
};
const stateOf = (role: string): string =>
  role === 'gone' ? 'withdrawn' : role === 'replaced' ? 'replaced' : 'in_force';

let database: string;
before(async () => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  // By the real run, which makes the months of the events too.
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  server.sql(database, openerSql);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ${[firmA, firmB].map((id) => `('${id}', 'active', false, '${zones[id] ?? ''}')`).join(', ')};
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ('${admin}', '${firmA}', 'firm_user', 'active'), ('${second}', '${firmA}', 'firm_user', 'active'),
       ('${adminB}', '${firmB}', 'firm_user', 'active');
     INSERT INTO identity.permission_key (name, permission_group) VALUES ('claim.sign', 'approval');
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state, second_person)
     VALUES ('claim.sign', 'invented', 'approval', 'C3', 'yes', 'firm', false, 'r1', 'in_force', true);
     INSERT INTO audit.action (code, class, detail_keys) VALUES ('invitation.expired', 'change', '{by}');
     INSERT INTO identity.role_key (code, side) VALUES
       ${Object.entries(sides)
         .map(([role, side]) => `('${role}', '${side}')`)
         .join(', ')};
     INSERT INTO identity.role (code, name, version, release, state) VALUES
       ${Object.keys(sides)
         .map((role) => `('${role}', '${role}', 1, 'r1', '${stateOf(role)}')`)
         .join(', ')};
     INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, 'firm', true FROM identity.role r, identity.permission p WHERE r.code = 'signer'`,
  );
});
beforeEach(() => {
  sql('DELETE FROM identity.invitation');
});

const sql = (text: string): string => server.sql(database, text);
const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_application'), work);

const by = (account: string, firm = firmA): Stated => ({
  firm,
  account,
  permissions: [permission],
});
const ofB = by(adminB, firmB);

/** One call in a transaction of its own under the scope: the row it names, or why it was refused. */
async function called(
  login: Client,
  name: string,
  values: (string | Buffer | null)[],
  stated: Stated | null = by(admin),
  role?: string,
): Promise<string | null> {
  await login.query('BEGIN');
  try {
    if (stated !== null) await login.query(opens(stated));
    if (role !== undefined) await login.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await login.query<{ id: string | null }>(
      `SELECT platform.${name}(${values.map((_, at) => `$${String(at + 1)}`).join(', ')}) AS id`,
      values,
    );
    await login.query('COMMIT');
    assert.equal(rows.length, 1);
    return rows[0]?.id ?? null;
  } catch (error) {
    await login.query('ROLLBACK');
    const { code, constraint } = error as DatabaseError;
    return [code, constraint].filter((one) => one !== undefined).join(' ');
  }
}
const make = (
  login: Client,
  address: string | null,
  role: string | null = null,
  stated?: Stated | null,
) => called(login, 'invitation_make', [address, role], stated);
const again = (login: Client, id: string | null, stated?: Stated | null) =>
  called(login, 'invitation_again', [id], stated);
const revoke = (login: Client, id: string | null, stated?: Stated | null) =>
  called(login, 'invitation_revoke', [id], stated);

/** The row that a call named. A call that named none fails the test. */
function named(said: string | null): string {
  assert.match(said ?? 'none', /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  return said ?? '';
}

/** What a sender makes, each time anew: a token of 32 bytes, and what stands for a hashed code. */
const raw: string[] = [];
interface Secrets {
  token: Buffer;
  code: string;
}
function secrets(): Secrets {
  const [token, code] = [randomBytes(32), randomBytes(10).toString('hex')];
  raw.push(token.toString('hex'), token.toString('base64url'), token.toString('base64'), code);
  return { token, code };
}
/** The hash of each, made here by the database's own function: what is stored is neither of them. */
const hashed = ({ token, code }: Secrets): [Buffer, string] => {
  const [ofToken = '', ofCode = ''] = sql(
    `SELECT encode(sha256('\\x${token.toString('hex')}'), 'hex') || ' ' || encode(sha256('${code}'), 'hex')`,
  ).split(' ');
  return [Buffer.from(ofToken, 'hex'), `invented:${ofCode}`];
};
/** Nobody may send yet: the function runs here as its owner, in the scope of the firm. */
const send = (
  rival: Client,
  id: string | null,
  hashes: (Buffer | string | null)[],
  stated = by(admin),
) => called(rival, 'invitation_sending', [id, ...hashes], stated, owner);

/** A row that a hand wrote, open and just made where nothing else is said. */
function written(address: string, more: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    firm_id: `'${firmA}'`,
    email_address: `'${address}'`,
    account_kind: `'firm_user'`,
    invited_by: `'${admin}'`,
    state: `'pending'`,
    invited_at: 'now()',
    expires_at: `now() + interval '1 hour'`,
    ...more,
  };
  return (
    sql(
      `INSERT INTO identity.invitation (${Object.keys(values).join(', ')})
       VALUES (${Object.values(values).join(', ')}) RETURNING id`,
    ).split('\n')[0] ?? ''
  );
}
/** Every state that is not open, as a row of it stands. */
const closed: Record<string, Record<string, string>> = {
  accepted: { state: `'accepted'`, account_id: `'${second}'` },
  revoked: { state: `'revoked'` },
  expired: { state: `'expired'` },
  'past its time': { expires_at: `clock_timestamp() - interval '1 millisecond'` },
  'sent again and past its time': {
    state: `'sent_again'`,
    expires_at: `clock_timestamp() - interval '1 millisecond'`,
  },
};
/** The rows, oldest first: the address, the state, the version, the attempts and the hashes. */
function standing(): string[] {
  const said = sql(
    `SELECT string_agg(concat_ws(' ', email_address, state, version, attempts,
              CASE WHEN token_hash IS NULL AND code_hash IS NULL THEN 'unsent' ELSE 'sent' END), E'\\n' ORDER BY invited_at, id)
       FROM identity.invitation`,
  );
  return said === '' ? [] : said.split('\n');
}
const everything = (): string =>
  sql(`SELECT md5(concat((SELECT string_agg(i::text, ',' ORDER BY i.id) FROM identity.invitation i),
                         (SELECT string_agg(a::text, ',' ORDER BY a.id) FROM identity.account a),
                         (SELECT string_agg(f::text, ',' ORDER BY f.id) FROM identity.firm f)))`);
/** That a time stands 72 hours after it was asked for, and by how much not. */
const isAnew = (id: string): string =>
  sql(
    `SELECT expires_at BETWEEN clock_timestamp() + interval '71 hours 59 minutes' AND clock_timestamp() + interval '72 hours'
       FROM identity.invitation WHERE id = '${id}'`,
  );

/** Until a call of the login stands before a lock. */
async function waits(rival: Client, pid: number, name: string): Promise<void> {
  for (let turn = 0; ; turn += 1) {
    const { rowCount } = await rival.query(
      `SELECT FROM pg_stat_activity WHERE pid = ${String(pid)} AND wait_event_type = 'Lock' AND query LIKE '%${name}%'`,
    );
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

test('invitation: one is made for an address, with its inviter, its role or none, no token and 72 hours [FR-P1-003, FR-P1-006, FR-P1-196]', async () => {
  await asPeople(async (login) => {
    const without = named(await make(login, 'a.poster+one@sample.example'));
    const withRole = named(
      await make(login, 'a.coder@xn--sample-9ua.example', 'coder', by(second)),
    );
    const row = (id: string): string =>
      sql(
        `SELECT concat_ws(' ', firm_id, email_address, account_kind, coalesce(role_code, 'none'), coalesce(role_side, 'none'),
                          invited_by, state, attempts, version, extract(epoch FROM expires_at - invited_at) / 3600.0,
                          num_nulls(token_hash, code_hash, account_id))
           FROM identity.invitation WHERE id = '${id}'`,
      );
    assert.equal(
      row(without),
      `${firmA} a.poster+one@sample.example firm_user none none ${admin} pending 0 1 72.0000000000000000 3`,
    );
    assert.equal(
      row(withRole),
      `${firmA} a.coder@xn--sample-9ua.example firm_user coder firm ${second} pending 0 1 72.0000000000000000 3`,
    );
    for (const id of [without, withRole]) assert.equal(isAnew(id), 't');
    // The inviter's own address is one as each other: nothing is asked of it here.
    named(await make(login, 'the.inviter@sample.example', 'coder'));
  });
});

test('invitation: a role that two people give, and that of the administrator, are carried [FR-P1-006, FR-P2-128, LD-228]', async () => {
  await asPeople(async (login) => {
    for (const role of ['signer', 'firm_administrator']) {
      const id = named(await make(login, `${role}@sample.example`, role));
      assert.equal(sql(`SELECT role_code FROM identity.invitation WHERE id = '${id}'`), role);
    }
  });
  assert.equal(sql('SELECT count(*) FROM identity.role_grant'), '0');
});

test('invitation: a role that no firm has now is one answer, and nothing is written [FR-P1-006, FR-P2-090]', async () => {
  // One of the address stands past its time: it is left as it is, too.
  written('a.poster@sample.example', closed['past its time']);
  const before = everything();
  await asPeople(async (login) => {
    for (const role of ['unknown', 'support', 'client_user', 'gone', 'replaced', '', 'Coder']) {
      assert.equal(await make(login, 'a.poster@sample.example', role), null, role);
    }
  });
  assert.equal(everything(), before);
});

test('invitation: sent again it lives anew, and the token and the code of before are gone [FR-P1-004, FR-P1-003]', async () => {
  await asPeople((login) =>
    asSuperuser(async (rival) => {
      const id = named(await make(login, 'a.poster@sample.example', 'coder'));
      assert.equal(await send(rival, id, hashed(secrets())), id);
      sql(
        `UPDATE identity.invitation SET attempts = 5, expires_at = now() + interval '1 minute' WHERE id = '${id}'`,
      );
      assert.deepEqual(standing(), ['a.poster@sample.example pending 2 5 sent']);
      assert.equal(await again(login, id, by(second)), id);
      assert.deepEqual(standing(), ['a.poster@sample.example sent_again 3 0 unsent']);
      assert.equal(isAnew(id), 't');
      // Who invited, with what, and when it was made stay as they were.
      assert.equal(
        sql(
          `SELECT invited_by || ' ' || role_code || ' ' || (invited_at < expires_at - interval '72 hours') FROM identity.invitation`,
        ),
        `${admin} coder true`,
      );
      assert.equal(await again(login, id), id);
      assert.deepEqual(standing(), ['a.poster@sample.example sent_again 4 0 unsent']);
    }),
  );
});

test('invitation: one that is revoked is open to nothing more [FR-P1-004]', async () => {
  await asPeople(async (login) => {
    const [one, two] = [
      named(await make(login, 'one@sample.example')),
      named(await make(login, 'two@sample.example')),
    ];
    named(await again(login, two));
    for (const id of [one, two]) {
      assert.equal(await revoke(login, id, by(second)), id);
      assert.equal(await revoke(login, id), null);
      assert.equal(await again(login, id), null);
    }
    assert.deepEqual(standing(), [
      'one@sample.example revoked 2 0 unsent',
      'two@sample.example revoked 3 0 unsent',
    ]);
  });
});

test('invitation: whatever is not open, of another firm or of nobody is one answer, and stays as it is [FR-P1-003, FR-P1-004, FR-P2-001]', async () => {
  const rows = Object.entries(closed).map(([state, more], at) => [
    state,
    written(`n${String(at)}@sample.example`, more),
  ]);
  rows.push([
    'of another firm',
    written('b@sample.example', { firm_id: `'${firmB}'`, invited_by: `'${adminB}'` }),
  ]);
  rows.push(['of nobody', nobody]);
  const before = everything();
  await asPeople((login) =>
    asSuperuser(async (rival) => {
      for (const [state = '', id = ''] of rows) {
        assert.equal(await again(login, id), null, state);
        assert.equal(await revoke(login, id), null, state);
        assert.equal(await send(rival, id, hashed(secrets())), null, state);
      }
      assert.equal(everything(), before);
      // The other side: the same calls reach a row that is open.
      const id = written('open@sample.example', { state: `'sent_again'` });
      for (const call of [again, revoke]) assert.equal(await call(login, id), id);
    }),
  );
});

test('invitation: a sending stores two hashes for an open one, the next replaces them, and the time does not move [FR-P1-196, SR-P1-008, FR-P1-004]', async () => {
  await asSuperuser(async (rival) => {
    const id = written('a.poster@sample.example');
    const until = sql('SELECT expires_at FROM identity.invitation');
    const held = (): string =>
      sql(
        `SELECT encode(token_hash, 'hex') || ' ' || code_hash FROM identity.invitation WHERE id = '${id}'`,
      );
    const [first, next] = [hashed(secrets()), hashed(secrets())];
    assert.equal(await send(rival, id, first), id);
    assert.equal(held(), `${first[0].toString('hex')} ${first[1]}`);
    sql(`UPDATE identity.invitation SET attempts = 4`);
    assert.equal(await send(rival, id, next), id);
    assert.equal(held(), `${next[0].toString('hex')} ${next[1]}`);
    assert.deepEqual(standing(), ['a.poster@sample.example pending 3 0 sent']);
    assert.equal(sql('SELECT expires_at FROM identity.invitation'), until);

    // A hash that is not one, or that is left out, is no sending.
    const before = everything();
    for (const [hashes, refusal] of [
      [[null, next[1]], '22004'],
      [[next[0], null], '22004'],
      [[randomBytes(31), next[1]], '23514 invitation_token_hash'],
      [[randomBytes(32), ''], '23514 invitation_code_hash'],
      [[randomBytes(32), 'c'.repeat(201)], '23514 invitation_code_hash'],
    ] as const) {
      assert.equal(await send(rival, id, [...hashes]), refusal);
    }
    assert.equal(await send(rival, null, hashed(secrets())), '22004');
    assert.equal(everything(), before);
    assert.equal(await send(rival, id, [randomBytes(32), 'c'.repeat(200)]), id);
  });
});

test('invitation: the hash of a token is that of one invitation, in whichever firm it stands [FR-P1-003, SR-P2-014, LD-228]', async () => {
  const known = '23505 invitation_token';
  await asSuperuser(async (rival) => {
    const [one, two] = [written('one@sample.example'), written('two@sample.example')];
    const theirs = written('one@sample.example', {
      firm_id: `'${firmB}'`,
      invited_by: `'${adminB}'`,
    });
    const [ours, other] = [hashed(secrets()), hashed(secrets())];
    assert.equal(await send(rival, one, ours), one);
    assert.equal(await send(rival, theirs, other, ofB), theirs);
    const before = everything();
    const [, fresh] = hashed(secrets());
    assert.equal(await send(rival, two, [ours[0], fresh]), known);
    assert.equal(await send(rival, two, [other[0], fresh]), known, 'of another firm');
    assert.equal(await send(rival, theirs, [ours[0], fresh], ofB), known, 'of another firm');
    // Nor is a token sent twice for the one that holds it, or taken over from one that is closed.
    assert.equal(await send(rival, one, [ours[0], fresh]), known);
    assert.equal(everything(), before);
    sql(`UPDATE identity.invitation SET state = 'revoked' WHERE id = '${theirs}'`);
    assert.equal(await send(rival, two, [other[0], fresh]), known);
    // By a hand, inside a firm, the index refuses it.
    await inTransaction(rival, async () => {
      assert.equal(
        await attempt(rival, {
          text: 'UPDATE identity.invitation SET token_hash = $1, code_hash = $2 WHERE id = $3',
          values: [...ours, two],
        }),
        '23505',
      );
    });
  });
});

test('invitation: the inviter is told nothing of an address that is in use elsewhere [FR-P1-100, ST-P1-009]', async () => {
  // An account holds no address before it is accepted with one: the accepted invitation of
  // another firm stands in for the account that lives by it.
  const elsewhere = { firm_id: `'${firmB}'`, invited_by: `'${adminB}'` };
  written('used@sample.example', {
    ...elsewhere,
    state: `'accepted'`,
    account_id: `'${adminB}'`,
  });
  written('invited@sample.example', elsewhere);
  await asPeople(async (login) => {
    const said: string[] = [];
    for (const address of ['unused', 'used', 'invited']) {
      const id = named(await make(login, `${address}@sample.example`, 'coder'));
      said.push(
        sql(
          `SELECT regexp_replace((to_jsonb(i) - '{id,invited_at,expires_at}'::text[])::text, '${address}@', '@')
             FROM identity.invitation i WHERE id = '${id}'`,
        ),
      );
      assert.equal(isAnew(id), 't');
    }
    assert.deepEqual(said, Array(3).fill(said[0]));
  });
  assert.equal(
    sql(
      `SELECT string_agg(state, ',') FROM identity.invitation WHERE email_address = 'invited@sample.example'`,
    ),
    'pending,pending',
  );
  // As it is written: the making asks for no address without its firm, and for no account.
  assert.deepEqual(
    sql(
      `SELECT string_agg(m[1], ' ' ORDER BY m[1]) FROM pg_proc, regexp_matches(prosrc, '(?:FROM|UPDATE|JOIN|INTO)\\s+(identity\\.\\w+)', 'g') m
        WHERE proname = 'invitation_make'`,
    ).split(' '),
    [
      'identity.firm',
      ...Array<string>(4).fill('identity.invitation'),
      'identity.role',
      'identity.role_key',
    ],
  );
});

test('invitation: a second open one of the address is refused in the firm, and a new one is made once it is closed [FR-P1-003, FR-P1-004]', async () => {
  await asPeople(async (login) => {
    const address = 'a.poster@sample.example';
    const first = named(await make(login, address));
    for (const change of [again, null]) {
      const before = everything();
      assert.equal(await make(login, address, 'coder', by(second)), open);
      assert.equal(everything(), before);
      if (change !== null) named(await change(login, first));
    }
    named(await revoke(login, first));
    named(await make(login, address));
    assert.equal(await make(login, address), open);
    assert.deepEqual(standing(), [
      `${address} revoked 3 0 unsent`,
      `${address} pending 1 0 unsent`,
    ]);
    // One that was accepted or has expired is no more in the way.
    for (const [state, more] of Object.entries(closed)) {
      const other = `${state.replaceAll(' ', '.')}@sample.example`;
      written(other, more);
      named(await make(login, other));
    }
  });
});

test('invitation: a making writes that a row expired where the time of this address in this firm has passed, and of no other, with an event [FR-P1-003, LD-228]', async () => {
  const address = 'a.poster@sample.example';
  const past = closed['past its time'] ?? {};
  const rows = {
    stale: written(address, past),
    'of another address': written('other@sample.example', past),
    'of another firm': written(address, {
      ...past,
      firm_id: `'${firmB}'`,
      invited_by: `'${adminB}'`,
    }),
    open: written('open@sample.example', { expires_at: `clock_timestamp() + interval '1 minute'` }),
    accepted: written(address, { ...closed.accepted, ...past }),
    revoked: written(address, { ...closed.revoked, ...past }),
  };
  const states = (): Record<string, string> =>
    Object.fromEntries(
      Object.entries(rows).map(([name, id]) => [
        name,
        sql(`SELECT state || ' ' || version FROM identity.invitation WHERE id = '${id}'`),
      ]),
    );
  const before = states();
  await asPeople(async (login) => {
    const events = (): string =>
      sql(
        `SELECT string_agg(concat_ws(' ', e.outcome, e.record_type, r.subject_id, e.detail::text, a.subject_id), ',' ORDER BY e.id)
           FROM audit.event e
           JOIN audit.identity_record r ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
           JOIN audit.identity_record a ON a.firm_id = e.firm_id AND a.internal_identifier = e.actor_identifier
          WHERE e.action = 'invitation.expired' AND r.subject_id IN ('${Object.values(rows).join("', '")}')`,
      );
    assert.equal(await make(login, 'open@sample.example'), open);
    assert.deepEqual(states(), before);
    // One that is refused after it looked leaves the row as it was, and no event.
    sql(
      `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
       SELECT '${firmA}', 'n' || n || '@sample.example', 'firm_user', '${admin}', 'revoked', now() FROM generate_series(1, 100) n`,
    );
    assert.equal(await make(login, address), limit);
    assert.deepEqual([states(), events()], [before, '']);
    sql(`DELETE FROM identity.invitation WHERE email_address LIKE 'n%'`);
    // Its end is written with its event, by whoever made the next.
    named(await make(login, address, null, by(second)));
    assert.deepEqual(states(), { ...before, stale: 'expired 2' });
    assert.equal(events(), `done invitation ${rows.stale} {"by": "making"} ${second}`);
  });
  // The owner may call the writer of events, and writes with it this one and nothing else.
  assert.equal(
    sql(
      `SELECT string_agg(p.proname || ' ' || m[1], ',') FROM pg_proc p,
              regexp_matches(p.prosrc, 'audit_append\\(([^,]*, [^,]*)', 'g') m
        WHERE pg_get_userbyid(p.proowner) = '${owner}'`,
    ),
    "invitation_make 'invitation.expired', 'done'",
  );
  assert.equal(
    sql(
      `SELECT sum(regexp_count(prosrc, 'audit_append')) FROM pg_proc WHERE pg_get_userbyid(proowner) = '${owner}'`,
    ),
    '1',
  );
});

test('invitation: an address is that of one mailbox, written in one way, whoever writes it [FR-P1-003, SR-P2-010, LD-228]', async () => {
  const at = '@sample.example';
  /** Of 64, 63 and 63 characters, and as many more as it takes to come to the count. */
  const long = (count: number): string =>
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(count - 193)}`;
  const taken = [
    ...['a@b.c', `first.last+a.tag${at}`, `50%_off-1${at}`, `-a-${at}`, `7${at}`, `+${at}`],
    ...[
      'b@xn--sample-9ua.xn--example-9ua',
      'b@a-b.sample.example',
      'b@1.2.sample.3x',
      'b@a--b.example',
    ],
    ...[`${'a'.repeat(64)}${at}`, `b@${'b'.repeat(63)}.example`, long(254)],
  ];
  assert.equal(long(254).length, 254);
  const refused = [
    // Another way to write the same mailbox.
    ...[
      'b@x.example.',
      'b@x.example..',
      'B@x.example',
      'b@X.example',
      ' b@x.example',
      'b@x.example ',
    ],
    // What the head of a mail could read as another, or as more than one.
    ...['<b@x.example>', 'b@x.example>', 'a,b@x.example', 'b@x.example,c', 'b@x.example;c'],
    ...[
      'b@x.example?bcc=z',
      'b@x.example\nbcc:z',
      'b@x.example\n',
      'b\r@x.example',
      '"b"@x.example',
    ],
    ...["o'b@x.example", '(b)@x.example', 'b@x.example(c)', '[b]@x.example', 'b\\c@x.example'],
    ...['b:c@x.example', 'b@x.example:25', 'b/c@x.example', 'b!c@x.example', 'b c@x.example'],
    // An address of a machine.
    ...['b@[127.0.0.1]', 'b@127.0.0.1', 'b@x.123', 'b@[ipv6:::1]', 'b@::1'],
    // No address.
    ...[
      '',
      'b',
      '@',
      at,
      'b@',
      'b@x',
      'b@.example',
      'b@x..example',
      'b@@x.example',
      'b@c@x.example',
    ],
    ...[
      '.b@x.example',
      'b.@x.example',
      'a..b@x.example',
      'b@-x.example',
      'b@x-.example',
      'b@x_y.example',
    ],
    ...[
      'b@x.-example',
      'b@x.example-',
      'b\u00e9@x.example',
      'b@\u00e9.example',
      '\u212a@x.example',
    ],
    ...[
      `${'a'.repeat(65)}${at}`,
      `b@${'b'.repeat(64)}.example`,
      `b@x.${'e'.repeat(64)}`,
      long(255),
    ],
  ];
  await asPeople(async (login) => {
    for (const address of refused) {
      assert.equal(
        await make(login, address),
        '23514 invitation_email_address',
        JSON.stringify(address),
      );
    }
    assert.equal(await make(login, null), '22004');
    assert.deepEqual(standing(), []);
    for (const address of taken) named(await make(login, address));
    assert.equal(standing().length, taken.length);
  });
  await asSuperuser((rival) =>
    inTransaction(rival, async () => {
      assert.equal(
        await attempt(rival, `UPDATE identity.invitation SET email_address = upper(email_address)`),
        '23514',
      );
    }),
  );
});

test('invitation: a hundred are made in a day of the firm, by its own zone, and one more is refused [ST-P1-020]', async () => {
  /** So many of a firm, made by a hand at a time that is stated from the start of its day. */
  const made = (firm: string, count: number, from: string, state = 'revoked'): void => {
    sql(
      `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, invited_at, expires_at)
       SELECT '${firm}', 'n' || n || '@sample.example', 'firm_user', '${firm === firmA ? admin : adminB}', '${state}',
              date_trunc('day', now(), '${zones[firm] ?? ''}') + interval '${from}', now()
         FROM generate_series(1, ${String(count)}) n`,
    );
  };
  await asPeople(async (login) => {
    for (const [firm, stated] of [
      [firmA, by(admin)],
      [firmB, ofB],
    ] as const) {
      sql('DELETE FROM identity.invitation');
      // Those of the day before, those of the day after and those of another firm do not count.
      made(firm, 100, '-1 microsecond');
      made(firm, 100, '1 day 1 hour');
      made(firm === firmA ? firmB : firmA, 100, '0');
      // Whatever became of them since, and from the first instant of the day on.
      made(firm, 60, '0');
      made(firm, 39, '0', 'expired');
      const hundredth = named(await make(login, 'hundredth@sample.example', null, stated));
      const before = everything();
      assert.equal(await make(login, 'one.over@sample.example', null, stated), limit, firm);
      assert.equal(everything(), before);
      // Sent again or revoked it is none more, and none less.
      named(await again(login, hundredth, stated));
      named(await revoke(login, hundredth, stated));
      assert.equal(await make(login, 'one.over@sample.example', null, stated), limit, firm);
      // On another day it works again.
      sql(
        `UPDATE identity.invitation SET invited_at = invited_at - interval '2 days' WHERE firm_id = '${firm}'
            AND invited_at < now()`,
      );
      named(await make(login, 'one.over@sample.example', null, stated));
    }
  });
});

test('invitation: of two makings at once at 99 one passes, 20 times [ST-P1-020, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 20; round += 1) {
        sql(
          `DELETE FROM identity.invitation;
           INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, invited_at, expires_at)
           SELECT '${firmA}', 'n' || n || '@sample.example', 'firm_user', '${admin}', 'pending', now(), now() + interval '72 hours'
             FROM generate_series(1, 99) n`,
        );
        const both = await Promise.all([
          make(one, 'one@sample.example'),
          make(two, 'two@sample.example', null, by(second)),
        ]);
        assert.equal(both.filter((said) => said === limit).length, 1, JSON.stringify(both));
        assert.equal(sql('SELECT count(*) FROM identity.invitation'), '100');
      }
    }),
  );
});

test('invitation: of two makings at once for one address one passes, 20 times [FR-P1-003, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 20; round += 1) {
        sql('DELETE FROM identity.invitation');
        // Every other time one of the address stands past its time, which both would close.
        if (round % 2 === 1) written('a@sample.example', closed['past its time']);
        const both = await Promise.all([
          make(one, 'a@sample.example'),
          make(two, 'a@sample.example', null, by(second)),
        ]);
        assert.equal(both.filter((said) => said === open).length, 1, JSON.stringify(both));
        assert.equal(standing().filter((line) => line.includes('pending')).length, 1);
      }
    }),
  );
});

test('invitation: sent again twice at once it takes two steps, and against a revoke it ends in one order, 20 times [FR-P1-004, ADR-055]', async () => {
  await asPeople((one) =>
    asPeople(async (two) => {
      for (const login of [one, two]) await patient(login);
      for (let round = 0; round < 20; round += 1) {
        sql('DELETE FROM identity.invitation');
        const id = named(await make(one, 'a@sample.example'));
        assert.deepEqual(await Promise.all([again(one, id), again(two, id, by(second))]), [id, id]);
        assert.deepEqual(standing(), ['a@sample.example sent_again 3 0 unsent']);
        const [sent, gone] = await Promise.all([again(one, id), revoke(two, id)]);
        assert.equal(gone, id);
        assert.ok(sent === id || sent === null, String(sent));
        assert.deepEqual(standing(), [
          `a@sample.example revoked ${sent === null ? '4' : '5'} 0 unsent`,
        ]);
      }
    }),
  );
});

test('invitation: a making holds the row of its firm before it looks, and a sending again does not [ST-P1-020, ADR-055]', async () => {
  await asSuperuser((rival) =>
    asPeople(async (login) => {
      const pid = await patient(login);
      const id = named(await make(login, 'a@sample.example'));
      await rival.query('BEGIN');
      await rival.query(`SELECT FROM identity.firm WHERE id = '${firmA}' FOR NO KEY UPDATE`);
      const said = make(login, 'b@sample.example');
      await waits(rival, pid, 'invitation_make');
      // What is written while it waits is what it finds.
      await rival.query(
        `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
         VALUES ('${firmA}', 'b@sample.example', 'firm_user', '${admin}', 'pending', now() + interval '1 hour')`,
      );
      await rival.query('COMMIT');
      assert.equal(await said, open);
      // The other two wait for no firm.
      await rival.query('BEGIN');
      await rival.query(`SELECT FROM identity.firm WHERE id = '${firmA}' FOR NO KEY UPDATE`);
      assert.equal(await again(login, id), id);
      assert.equal(await revoke(login, id), id);
      await rival.query('ROLLBACK');
    }),
  );
  // As it is written: whether they may, the firm, and only then the rows; and what is open ends
  // at its time, not after it.
  const sources = sql(
    `SELECT string_agg(prosrc, '||' ORDER BY proname) FROM pg_proc WHERE proname LIKE 'invitation\\_%'`,
  ).split('||');
  assert.equal(sources.length, 6);
  const making = sources.find((text) => text.includes('INSERT INTO')) ?? '';
  const places = [
    'platform.invitation_change_checked()',
    'FOR NO KEY UPDATE',
    'identity.role ',
    'identity.invitation',
  ].map((part) => making.indexOf(part));
  assert.ok(places.every((place) => place > 0));
  assert.deepEqual(
    places,
    [...places].sort((a, b) => a - b),
  );
  assert.match(making, /expires_at <= clock_timestamp\(\)/);
  assert.equal(
    sources.filter((text) => text.includes('i.expires_at > clock_timestamp()')).length,
    3,
  );
});

test('invitation: only a person of the staff who may for the whole firm writes one [FR-P1-006, SR-P2-050, ADR-002, ADR-003]', async () => {
  const id = written('a@sample.example');
  const before = everything();
  /** All three, and that what else is wrong is not told before. */
  const all = async (login: Client, stated: Stated | null): Promise<(string | null)[]> => [
    await make(login, 'b@sample.example', null, stated),
    await again(login, id, stated),
    await revoke(login, id, stated),
    await make(login, null, 'unknown', stated),
    await again(login, null, stated),
    await revoke(login, null, stated),
  ];
  const refused = Array(6).fill(notPermitted);
  await asPeople(async (login) => {
    for (const kind of kinds) {
      for (const origin of origins) {
        if (kind === 'staff' && origin === 'person') continue;
        const account = kind === 'platform' ? null : admin;
        const said = await all(login, { ...by(admin), account, kind, origin });
        // Some pairs are no scope at all: the writer of the scope refuses those itself.
        for (const one of said) assert.ok(['42501', '22023'].includes(one ?? ''), kind);
        if (kind !== 'platform' && kind !== 'link') assert.deepEqual(said, refused, kind);
      }
    }
    assert.deepEqual(await all(login, null), refused, 'no scope');
    const of = { firm: firmA, account: admin, all: true, practices: [] };
    assert.deepEqual(await all(login, of), refused, 'no permission');
    assert.deepEqual(
      await all(login, { ...of, permissions: ['practice.assign', 'user.role.assign'] }),
      refused,
      'another permission',
    );
    assert.deepEqual(
      await all(login, { ...of, permissions: [permission], marks: ['assigned'] }),
      refused,
      'only for assigned practices',
    );
    assert.equal(everything(), before);
    // And whoever may is told what was left out.
    for (const call of [again, revoke]) assert.equal(await call(login, null), '22004');
    assert.equal(await again(login, id), id);
  });
});

test('invitation: one login runs three functions, nobody the sending, and the owner has its rights alone [ADR-003, LD-228]', async () => {
  const path = 'search_path=pg_catalog, pg_temp';
  assert.deepEqual(
    sql(
      `SELECT string_agg(p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner) || ' ' || p.prosecdef || ' ' || p.provolatile::text || ' '
                || array_to_string(p.proconfig, ',') || ' '
                || (SELECT coalesce(string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text)
                      FILTER (WHERE a.grantee <> p.proowner), '-') FROM aclexplode(p.proacl) a),
                E'\\n' ORDER BY p.oid::regprocedure::text COLLATE "C")
         FROM pg_proc p WHERE p.proname LIKE 'invitation\\_%'`,
    ).split('\n'),
    [
      `platform.invitation_again(uuid) ${owner} true v ${path} rcm_application`,
      `platform.invitation_change_checked() ${owner} false v ${path} -`,
      `platform.invitation_make(text,text) ${owner} true v ${path} rcm_application`,
      `platform.invitation_revoke(uuid) ${owner} true v ${path} rcm_application`,
      `platform.invitation_sending(uuid,bytea,text) ${owner} true v ${path} -`,
      `platform.invitation_token_known(bytea) rcm_owner_scope true s ${path} ${owner}`,
    ],
  );
  const id = written('a@sample.example');
  const functions = {
    'platform.invitation_make(text,text)': `SELECT platform.invitation_make('b@sample.example', NULL)`,
    'platform.invitation_again(uuid)': `SELECT platform.invitation_again('${id}')`,
    'platform.invitation_revoke(uuid)': `SELECT platform.invitation_revoke('${id}')`,
    'platform.invitation_sending(uuid,bytea,text)': `SELECT platform.invitation_sending('${id}', sha256('x'), 'c')`,
    'platform.invitation_change_checked()': 'SELECT platform.invitation_change_checked()',
    'platform.invitation_token_known(bytea)': `SELECT platform.invitation_token_known(sha256('x'))`,
  };
  const ofPeople = Object.keys(functions).slice(0, 3);
  for (const { name } of logins) {
    await connected(server.url(database, name), (login) =>
      inTransaction(login, async () => {
        // Also in the scope of whoever may invite, where the login can open one.
        if (name === 'rcm_application') await login.query(opens(by(admin)));
        for (const [one, call] of Object.entries(functions)) {
          const isGiven = name === 'rcm_application' && ofPeople.includes(one);
          assert.equal(
            sql(`SELECT has_function_privilege('${name}', '${one}', 'EXECUTE')`),
            isGiven ? 't' : 'f',
            `${name}: ${one}`,
          );
          assert.equal(await attempt(login, call), isGiven ? 1 : notPermitted, `${name}: ${one}`);
        }
        for (const statement of [
          `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
             VALUES ('${firmA}', 'c@sample.example', 'firm_user', '${admin}', 'pending', now())`,
          `UPDATE identity.invitation SET state = 'revoked'`,
          `UPDATE identity.invitation SET token_hash = sha256('x'), code_hash = 'c'`,
          'DELETE FROM identity.invitation',
          'SELECT id FROM identity.invitation FOR NO KEY UPDATE',
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, `${name}: ${statement}`);
        }
      }),
    );
  }
});

test('invitation: the application reads those of its firm for whoever may invite, and by no statement a hash [FR-P1-006, SR-P1-008, FR-P2-001]', async () => {
  const [ours, theirs] = [
    written('a@sample.example'),
    written('a@sample.example', { firm_id: `'${firmB}'`, invited_by: `'${adminB}'` }),
  ];
  await asSuperuser(async (rival) => {
    named(await send(rival, ours, hashed(secrets())));
    named(await send(rival, theirs, hashed(secrets()), ofB));
  });
  const readable = [
    ...['id', 'firm_id', 'email_address', 'account_kind', 'role_code', 'role_side', 'invited_by'],
    ...['invited_at', 'attempts', 'expires_at', 'state', 'account_id', 'version'],
  ];
  const held = (who: string): string[] =>
    sql(
      `SELECT string_agg(column_name, ',') FROM information_schema.column_privileges
        WHERE table_schema = 'identity' AND table_name = 'invitation' AND grantee = '${who}' AND privilege_type = 'SELECT'`,
    )
      .split(',')
      .sort();
  assert.deepEqual(held('rcm_application'), [...readable].sort());
  assert.deepEqual(
    sql(
      `SELECT string_agg(attname, ',') FROM pg_attribute WHERE attrelid = 'identity.invitation'::regclass AND attnum > 0`,
    )
      .split(',')
      .sort(),
    [...readable, 'code_hash', 'token_hash'].sort(),
  );
  for (const { name } of logins.filter((login) => login.name !== 'rcm_application')) {
    assert.deepEqual(held(name), [''], name);
  }
  await asPeople(async (login) => {
    const read = `SELECT ${readable.join(', ')} FROM identity.invitation`;
    for (const [stated, found] of [
      [by(admin), ours],
      [ofB, theirs],
    ] as const) {
      await inTransaction(login, async () => {
        await login.query(opens(stated));
        const { rows } = await login.query<{ id: string }>(read);
        assert.deepEqual(
          rows.map(({ id }) => id),
          [found],
        );
        for (const statement of [
          'SELECT token_hash FROM identity.invitation',
          'SELECT code_hash FROM identity.invitation',
          'SELECT * FROM identity.invitation',
          'SELECT i FROM identity.invitation AS i',
          'SELECT i::text FROM identity.invitation AS i',
          'SELECT to_jsonb(i) FROM identity.invitation AS i',
          'SELECT count(token_hash) FROM identity.invitation',
          'SELECT id FROM identity.invitation WHERE token_hash IS NOT NULL',
          `SELECT id FROM identity.invitation WHERE code_hash LIKE 'i%'`,
          'SELECT id FROM identity.invitation ORDER BY token_hash',
          'SELECT id FROM identity.invitation GROUP BY id, code_hash',
          'TABLE identity.invitation',
          'COPY identity.invitation TO STDOUT',
          'COPY identity.invitation (id, token_hash) TO STDOUT',
          'CREATE TEMP TABLE taken AS SELECT * FROM identity.invitation',
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, statement);
        }
      });
    }
    const ofFirm = { firm: firmA, account: admin, all: true, practices: [] };
    for (const stated of [
      ofFirm,
      { ...ofFirm, permissions: ['user.role.assign'] },
      { ...ofFirm, permissions: [permission], marks: ['assigned'] },
      { ...by(admin), kind: 'job' },
      null,
    ]) {
      await inTransaction(login, async () => {
        if (stated !== null) await login.query(opens(stated));
        assert.equal(await attempt(login, read), 0, JSON.stringify(stated));
      });
    }
  });
});

test('invitation: under the scope of a firm the owner reads and writes no row of another, and no hash [FR-P2-001, ADR-002, ADR-003]', async () => {
  written('a@sample.example');
  written('a@sample.example', { firm_id: `'${firmB}'`, invited_by: `'${adminB}'` });
  const seen = [
    'SELECT id, firm_id, email_address, state, expires_at, invited_at, version FROM identity.invitation',
    `UPDATE identity.invitation SET state = 'sent_again', expires_at = now(), attempts = 0, token_hash = NULL, code_hash = NULL, version = version + 1`,
  ];
  const cases = [
    [by(admin), 1],
    [ofB, 1],
    [null, 0],
  ] as const;
  await asSuperuser(async (rival) => {
    for (const [stated, count] of cases) {
      for (const isOpen of [false, true]) {
        await inTransaction(rival, async () => {
          if (stated !== null) await rival.query(opens(stated));
          // Else the wall of what it reads would hide that of what it writes.
          if (isOpen) {
            await rival.query(`ALTER POLICY ${owner}_select ON identity.invitation USING (true)`);
          }
          await rival.query(`SET LOCAL ROLE ${owner}`);
          const found: (string | number)[] = [];
          for (const statement of seen) found.push(await attempt(rival, statement));
          assert.deepEqual(found, [isOpen ? 2 : count, count], stated?.firm ?? 'no scope');
          for (const [firm, account] of [
            [firmA, admin],
            [firmB, adminB],
          ] as const) {
            assert.equal(
              await attempt(
                rival,
                `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
                 VALUES ('${firm}', 'new@sample.example', 'firm_user', '${account}', 'pending', now())`,
              ),
              stated?.firm === firm ? 1 : notPermitted,
            );
          }
          for (const statement of [
            'SELECT token_hash FROM identity.invitation',
            'SELECT code_hash FROM identity.invitation',
            'SELECT invited_by FROM identity.invitation',
            `UPDATE identity.invitation SET email_address = 'x@sample.example'`,
            `UPDATE identity.invitation SET firm_id = '${firmA}'`,
            `UPDATE identity.invitation SET invited_by = '${admin}'`,
            `UPDATE identity.invitation SET role_code = 'coder', role_side = 'firm'`,
            'UPDATE identity.invitation SET invited_at = now()',
            `UPDATE identity.invitation SET account_id = '${admin}'`,
            'DELETE FROM identity.invitation',
          ]) {
            assert.equal(await attempt(rival, statement), notPermitted, statement);
          }
        });
      }
    }
    // The owner of the scope finds one by its hash before a firm is known, and reads nothing else.
    await inTransaction(rival, async () => {
      await rival.query('SET LOCAL ROLE rcm_owner_scope');
      assert.equal(await attempt(rival, 'SELECT token_hash FROM identity.invitation'), 2);
      for (const column of ['id', 'firm_id', 'email_address', 'code_hash', 'state']) {
        assert.equal(
          await attempt(rival, `SELECT ${column} FROM identity.invitation`),
          notPermitted,
          column,
        );
      }
    });
  });
});

test('invitation: without the wall of the tables the functions themselves keep to the firm of the scope [FR-P2-001, ADR-002]', async () => {
  const theirs = written('a@sample.example', {
    firm_id: `'${firmB}'`,
    invited_by: `'${adminB}'`,
  });
  // One more of theirs is past its time, and they made a hundred today.
  written('stale@sample.example', {
    ...closed['past its time'],
    firm_id: `'${firmB}'`,
    invited_by: `'${adminB}'`,
  });
  sql(
    `INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
     SELECT '${firmB}', 'n' || n || '@sample.example', 'firm_user', '${adminB}', 'revoked', now() FROM generate_series(1, 100) n`,
  );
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
        assert.equal(await again(login, theirs), null);
        assert.equal(await revoke(login, theirs), null);
        assert.equal(await send(rival, theirs, hashed(secrets())), null);
        assert.equal(everything(), before);
        named(await make(login, 'a@sample.example'));
        named(await make(login, 'stale@sample.example'));
        assert.equal(
          sql(
            `SELECT string_agg(state, ',') FROM identity.invitation WHERE firm_id = '${firmB}' AND state <> 'revoked'`,
          ),
          'pending,pending',
        );
        // It holds the row of its own firm, and leaves that of the other.
        await inTransaction(login, async () => {
          await login.query(opens(by(admin)));
          await login.query(`SELECT platform.invitation_make('b@sample.example', NULL)`);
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

test('invitation: a row says what it is, and two open ones of an address stand in no firm [FR-P1-003, FR-P1-006, FR-P2-001, SR-P1-005]', async () => {
  await asSuperuser((rival) =>
    inTransaction(rival, async () => {
      const said = async (more: Record<string, string>): Promise<string> => {
        const values: Record<string, string> = {
          ...{
            firm_id: `'${firmA}'`,
            email_address: `'a@sample.example'`,
            invited_by: `'${admin}'`,
          },
          ...{ account_kind: `'firm_user'`, state: `'pending'`, expires_at: 'now()', ...more },
        };
        await rival.query('SAVEPOINT one');
        try {
          await rival.query(
            `INSERT INTO identity.invitation (${Object.keys(values).join(', ')}) VALUES (${Object.values(values).join(', ')})`,
          );
          return 'taken';
        } catch (error) {
          await rival.query('ROLLBACK TO one');
          const { code, constraint } = error as DatabaseError;
          return `${code ?? ''} ${constraint ?? ''}`.trim();
        }
      };
      const token = { token_hash: `sha256('x')`, code_hash: `'c'` };
      const cases: [Record<string, string>, string][] = [
        [{}, 'taken'],
        [{ state: `'sent_again'` }, '23505 invitation_open'],
        [{ firm_id: `'${firmB}'`, invited_by: `'${adminB}'` }, 'taken'],
        [{ state: `'revoked'` }, 'taken'],
        [{ state: `'expired'` }, 'taken'],
        [{ state: `'accepted'`, account_id: `'${second}'` }, 'taken'],
      ];
      const refused: [Record<string, string>, string][] = [
        [{ state: `'open'` }, '23514 invitation_state'],
        [{ state: `'accepted'` }, '23514 invitation_accepted'],
        [{ account_id: `'${second}'` }, '23514 invitation_accepted'],
        [{ state: `'accepted'`, account_id: `'${adminB}'` }, '23503 invitation_account'],
        [{ invited_by: `'${adminB}'` }, '23503 invitation_inviter'],
        [{ invited_by: 'NULL' }, '23502'],
        [{ account_kind: `'restoration'` }, '23514 invitation_account_kind'],
        [{ role_code: `'coder'` }, '23514 invitation_role_whole'],
        [{ role_side: `'firm'` }, '23514 invitation_role_whole'],
        [{ role_code: `'coder'`, role_side: `'client'` }, '23514 invitation_role_side'],
        [{ role_code: `'support'`, role_side: `'firm'` }, '23503 invitation_role'],
        [{ role_code: `'client_user'`, role_side: `'client'` }, '23514 invitation_role_side'],
        [{ attempts: '6' }, '23514 invitation_attempts'],
        [{ attempts: '-1' }, '23514 invitation_attempts'],
        [{ version: '0' }, '23514 invitation_version'],
        [{ token_hash: token.token_hash }, '23514 invitation_code_hash'],
        [{ code_hash: token.code_hash }, '23514 invitation_code_hash'],
      ];
      for (const [more, answer] of [
        ...cases,
        ...refused.map(([more, answer]): [Record<string, string>, string] => [
          { email_address: `'b@sample.example'`, ...more },
          answer,
        ]),
      ]) {
        assert.equal(await said(more), answer, JSON.stringify(more));
      }
      assert.equal(
        await said({ email_address: `'b@sample.example'`, attempts: '5', ...token }),
        'taken',
      );
      // As the data model names them, for a client's user of a later slice.
      assert.equal(
        await said({
          ...{ email_address: `'c@sample.example'`, account_kind: `'client_user'` },
          ...{ role_code: `'client_user'`, role_side: `'client'` },
        }),
        'taken',
      );
    }),
  );
});

test('invitation: the indexes, each for a question of the product [ST-P1-020, FR-P1-034]', () => {
  assert.deepEqual(
    sql(
      `SELECT string_agg(regexp_replace(pg_get_indexdef(indexrelid), '^CREATE | USING btree', '', 'g'), E'\\n' ORDER BY indexrelid::regclass::text)
         FROM pg_index WHERE indrelid = 'identity.invitation'::regclass`,
    ).split('\n'),
    [
      `INDEX invitation_inviter_open ON identity.invitation (firm_id, invited_by) WHERE (state = ANY (ARRAY['pending'::text, 'sent_again'::text]))`,
      'INDEX invitation_made ON identity.invitation (firm_id, invited_at)',
      `UNIQUE INDEX invitation_open ON identity.invitation (firm_id, email_address) WHERE (state = ANY (ARRAY['pending'::text, 'sent_again'::text]))`,
      'UNIQUE INDEX invitation_pkey ON identity.invitation (id)',
      'UNIQUE INDEX invitation_token ON identity.invitation (token_hash, firm_id)',
    ],
  );
});

// The last test: it reads what every one above made.
test('invitation: no table holds a token or a code as it was made [SR-P1-008, FR-P1-196]', async () => {
  const id = written('a@sample.example');
  await asSuperuser(async (rival) => {
    named(await send(rival, id, hashed(secrets())));
  });
  assert.ok(raw.length >= 40);
  const { rows } = await asSuperuser((client) =>
    client.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
    ),
  );
  const names = rows.map(({ name }) => name);
  assert.ok(names.includes('identity.invitation') && names.includes('audit.event'));
  const holding = (text: string): string[] =>
    names.filter(
      (name) => sql(`SELECT count(*) FROM ${name} t WHERE strpos(t::text, '${text}') > 0`) !== '0',
    );
  const last = raw.slice(-4);
  for (const text of last) assert.deepEqual(holding(text), []);
  // The other side: what is stored is found so.
  assert.deepEqual(
    holding(sql(`SELECT encode(token_hash, 'hex') FROM identity.invitation WHERE id = '${id}'`)),
    ['identity.invitation'],
  );
  assert.equal(
    sql(
      `SELECT count(*) FROM pg_proc WHERE proname LIKE 'invitation\\_%' AND prosrc ~* 'random|gen_|uuidv'`,
    ),
    '0',
  );
});
