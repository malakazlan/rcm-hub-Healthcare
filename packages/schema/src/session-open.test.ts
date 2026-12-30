import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { carrierNames, openerSql, opens } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const notPermitted = '42501';
const uuid = (tail: string): string => `0193c000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB, closed] = [uuid('0a'), uuid('0b'), uuid('0c')];
const [me, colleague, elsewhere] = [uuid('c1'), uuid('c2'), uuid('d1')];

let database: string;
before(async () => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder, tables });
  server.sql(database, openerSql);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York'),
       ('${closed}', 'closed', NULL, NULL);
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ('${me}', '${firmA}', 'firm_user', 'active'), ('${colleague}', '${firmA}', 'firm_user', 'active'),
       ('${elsewhere}', '${firmB}', 'firm_user', 'active');
     INSERT INTO identity.role_key (code, side) VALUES ('invented_role', 'firm');`,
  );
});

const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const as = <T>(login: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, login), work);
const asSignIn = <T>(work: (client: Client) => Promise<T>): Promise<T> => as('rcm_sign_in', work);
/** Both together, as nearly every test wants them: who sees all, and the login itself. */
const withBoth = <T>(work: (client: Client, login: Client) => Promise<T>): Promise<T> =>
  asSuperuser((client) => asSignIn((login) => work(client, login)));

const newValue = (): string => randomBytes(32).toString('base64url');
const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();
const address = '203.0.113.7';

interface Passkey {
  id: string;
  credential: string;
  account: string;
  publicKey: Buffer;
}
/** Adds a passkey as the superuser. */
async function passkey(
  client: Client,
  {
    account = me,
    firm = firmA,
    counter = 0,
    credential = newValue(),
    eligible = false,
  }: {
    account?: string;
    firm?: string;
    counter?: number;
    credential?: string;
    eligible?: boolean;
  } = {},
): Promise<Passkey> {
  const publicKey = randomBytes(77);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO identity.passkey
       (firm_id, account_id, credential_identifier, public_key, signature_count, transports,
        backup_eligible, backup_state)
     VALUES ($1, $2, $3, $4, $5, '{usb}', $6, false) RETURNING id`,
    [firm, account, credential, publicKey, counter, eligible],
  );
  return { id: rows[0]?.id ?? '', credential, account, publicKey };
}
/** An account in a firm of its own, in the state that a test is about, with a passkey. */
async function inState(
  client: Client,
  account: { kind?: string; state?: string },
  firm = 'active',
  eligible = false,
): Promise<Passkey> {
  const [firmId, accountId] = [randomUUID(), randomUUID()];
  await client.query(
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ($1, $2, CASE WHEN $2 <> 'closed' THEN false END, 'America/New_York')`,
    [firmId, firm],
  );
  await client.query(
    'INSERT INTO identity.account (id, firm_id, kind, state) VALUES ($1, $2, $3, $4)',
    [accountId, firmId, account.kind ?? 'firm_user', account.state ?? 'active'],
  );
  return passkey(client, { account: accountId, firm: firmId, eligible });
}

interface Kept {
  challenge: string;
  preSession: string;
}
const keeping = (
  challenge: string | null,
  preSession: string | null,
  kind = 'passkey_sign_in',
) => ({
  text: 'SELECT platform.challenge_keep($1, $2, $3)',
  values: [kind, challenge, preSession],
});
async function kept(login: Client, kind?: string): Promise<Kept> {
  const one = { challenge: newValue(), preSession: newValue() };
  await login.query(keeping(one.challenge, one.preSession, kind));
  return one;
}

const beginning = (credential: string | null, { challenge, preSession }: Kept) => ({
  text: 'SELECT * FROM platform.sign_in_begin($1, $2, $3)',
  values: [credential, challenge, preSession],
});
const begin = async (
  login: Client,
  credential: string | null,
  of: Kept,
): Promise<Record<string, unknown>[]> =>
  (await login.query<Record<string, unknown>>(beginning(credential, of))).rows;

interface Opening {
  counter?: number | null;
  synced?: boolean | null;
  token?: string | null;
  old?: string | null;
  source?: string | null;
  device?: string | null;
}
const opening = (
  credential: string | null,
  {
    counter = 0,
    synced = false,
    token = newValue(),
    old = null,
    source = address,
    device = null,
  }: Opening = {},
) => ({
  text: 'SELECT platform.session_open($1, $2, $3, $4, $5, $6, $7) AS id',
  values: [credential, counter, synced, token, old, source, device],
});
const open = async (
  login: Client,
  credential: string | null,
  more?: Opening,
): Promise<string | null> =>
  (await login.query<{ id: string | null }>(opening(credential, more))).rows[0]?.id ?? null;
const failing = (
  credential: string | null,
  why: string | null,
  source: string | null = address,
) => ({
  text: 'SELECT platform.sign_in_failed($1, $2, $3)',
  values: [credential, why, source],
});

/** Its waits and its rests are the test's: what a role may wait or idle would end them on a slow machine. */
const unhurried = (login: Client): Promise<unknown> =>
  login.query(
    "SET lock_timeout = '90s'; SET idle_in_transaction_session_timeout = 0; SET transaction_timeout = 0; SET statement_timeout = 0",
  );

/** One transaction that is committed. */
async function committed<T>(login: Client, work: () => Promise<T>): Promise<T> {
  await login.query('BEGIN');
  try {
    const answer = await work();
    await login.query('COMMIT');
    return answer;
  } catch (error) {
    await login.query('ROLLBACK');
    throw error;
  }
}
/** The whole of a sign-in, committed. */
async function signIn(
  login: Client,
  { credential }: Passkey,
  more?: Opening,
): Promise<string | null> {
  const of = await kept(login);
  return committed(login, async () => {
    assert.equal((await begin(login, credential, of)).length, 1);
    return open(login, credential, more);
  });
}
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'no refusal';
  } catch (error) {
    return (error as DatabaseError).code ?? String(error);
  }
};

/** A session as the superuser puts it there. */
async function session(
  client: Client,
  {
    account = me,
    firm = firmA,
    ended = false,
    ahead = 0,
  }: { account?: string; firm?: string; ended?: boolean; ahead?: number } = {},
): Promise<{ id: string; token: string }> {
  const token = newValue();
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at,
        state, ended_at, end_cause)
     VALUES ($1, $2, $3, clock_timestamp() - interval '1 minute',
             clock_timestamp() + make_interval(secs => $4), clock_timestamp() - interval '1 minute',
             ${ended ? "'ended', clock_timestamp(), 'signed_out'" : "'active', NULL, NULL"})
     RETURNING id`,
    [firm, account, sha256(token), ahead],
  );
  return { id: rows[0]?.id ?? '', token };
}
const standing = async (client: Client, id: string): Promise<string | undefined> => {
  const { rows } = await client.query<{ said: string }>(
    `SELECT concat_ws(' ', state, end_cause, ended_at >= last_activity_at) AS said
       FROM identity.session WHERE id = $1`,
    [id],
  );
  return rows[0]?.said;
};
const numberOf = async (client: Client, from: string, values: unknown[] = []): Promise<number> =>
  (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`, values)).rows[0]
    ?.n ?? -1;
const isKept = async (client: Client, { challenge }: Kept): Promise<boolean> =>
  (await numberOf(client, 'short.challenge WHERE value_hash = $1', [sha256(challenge)])) === 1;
/** What a sign-in could have written, by the version of each row but the challenges. */
const everything = async (client: Client): Promise<unknown> =>
  (
    await client.query(
      `SELECT (SELECT md5(string_agg(s.id::text || s.xmin::text, ',' ORDER BY s.id)) FROM identity.session s) AS sessions,
              (SELECT md5(string_agg(p.id::text || p.signature_count || p.version || coalesce(p.last_used_at::text, '-'), ',' ORDER BY p.id))
                 FROM identity.passkey p) AS passkeys,
              (SELECT count(*) FROM audit.event) AS events`,
    )
  ).rows;

/** The events of an account, with the subject of the record and what is there of each. */
async function eventsOf(client: Client, account: string): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT e.action, e.outcome, e.reason_code AS reason, e.record_type AS type, r.subject_id AS record,
            e.session_id AS session, host(e.source_address) AS address, e.actor_roles AS roles, e.detail
       FROM audit.event e
       JOIN audit.identity_record a
         ON a.firm_id = e.firm_id AND a.internal_identifier = e.actor_identifier
       LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
      WHERE a.subject_id = $1 ORDER BY e.id`,
    [account],
  );
  return rows;
}

const states = ['suspended', 'disabled', 'frozen', 'deactivated'];

test('session_open: after a begin it writes one session of the account, the counter of the passkey and one event [FR-P1-010, FR-P1-141, SR-P1-013, SR-P1-008, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await inState(client, {}, 'active', true);
    await client.query(
      `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       SELECT firm_id, id, kind, 'invented_role', 'firm', 'in_force' FROM identity.account WHERE id = $1`,
      [one.account],
    );
    const token = newValue();
    const of = await kept(login);
    const id = await committed(login, async () => {
      assert.deepEqual(await begin(login, one.credential, of), [
        {
          account_id: one.account,
          public_key: one.publicKey,
          // A 64-bit number: the driver hands it over as a text.
          signature_count: '0',
          backup_eligible: true,
        },
      ]);
      return open(login, one.credential, { counter: 5, synced: true, token, device: 'phone' });
    });
    assert.ok(id !== null);
    const { rows: sessions } = await client.query(
      `SELECT id, state, sign_in_method, host(source_address) AS address, device_type, device_hash,
              approximate_location, ended_at, identifier_hash = $2 AS "isOfToken",
              started_at = last_activity_at AND started_at = last_authenticated_at AS "atOnce",
              clock_timestamp() - started_at < interval '1 minute' AND started_at <= clock_timestamp() AS "isNow"
         FROM identity.session WHERE account_id = $1`,
      [one.account, sha256(token)],
    );
    assert.deepEqual(sessions, [
      {
        ...{ id, state: 'active', sign_in_method: 'passkey', address, device_type: 'phone' },
        ...{ device_hash: null, approximate_location: null, ended_at: null },
        ...{ isOfToken: true, atOnce: true, isNow: true },
      },
    ]);
    const { rows: passkeys } = await client.query(
      `SELECT signature_count::int AS counter, backup_state, version,
              last_used_at > clock_timestamp() - interval '1 minute' AS "isNow"
         FROM identity.passkey WHERE account_id = $1`,
      [one.account],
    );
    assert.deepEqual(passkeys, [{ counter: 5, backup_state: true, version: 2, isNow: true }]);
    assert.deepEqual(await eventsOf(client, one.account), [
      {
        ...{ action: 'session.signed_in', outcome: 'done', reason: null, type: 'session' },
        ...{ record: id, session: id, address, roles: ['invented_role'], detail: null },
      },
    ]);
    assert.equal(await isKept(client, of), false);
    // The token is one that resolves, and that opens a scope.
    await as('rcm_resolve', async (resolver) => {
      const { rows } = await resolver.query(
        `SELECT session_id, account_id FROM platform.session_resolve($1, 'staff', false)`,
        [token],
      );
      assert.deepEqual(rows, [{ session_id: id, account_id: one.account }]);
    });
    await as('rcm_application', (people) =>
      inTransaction(people, async () => {
        const { rows } = await people.query('SELECT session_id FROM platform.scope_begin($1)', [
          token,
        ]);
        assert.deepEqual(rows, [{ session_id: id }]);
      }),
    );
  });
});

test('sign_in_begin: a challenge is spent once, and a begin that is rolled back leaves it [SR-P1-019, ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    const of = await kept(login);
    await inTransaction(login, async () => {
      assert.equal((await begin(login, credential, of)).length, 1);
    });
    assert.equal(await isKept(client, of), true);
    await committed(login, async () => {
      assert.equal((await begin(login, credential, of)).length, 1);
    });
    // Marked, for its sign-in did not end: it is spent all the same.
    assert.equal(await isKept(client, of), true);
    await committed(login, async () => {
      assert.deepEqual(await begin(login, credential, of), []);
    });
  });
});

test('sign_in_begin: a challenge past its 5 minutes, of another kind or with another pre-session value is not there, and stays [SR-P1-019, ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    const old = await kept(login);
    const { rows } = await client.query<{ seconds: number }>(
      `SELECT extract(epoch FROM expires_at - clock_timestamp())::float8 AS seconds
         FROM short.challenge WHERE value_hash = $1`,
      [sha256(old.challenge)],
    );
    const seconds = rows[0]?.seconds ?? 0;
    assert.ok(seconds > 290 && seconds <= 300, String(seconds));
    const other = await kept(login, 'approval');
    const [mine, theirs] = [await kept(login), await kept(login)];
    // After the last of them: whoever keeps one removes what is past its time.
    await client.query(
      `UPDATE short.challenge SET expires_at = now() - interval '1 millisecond' WHERE value_hash = $1`,
      [sha256(old.challenge)],
    );
    for (const [said, row, asked] of [
      ['past its time', old, old],
      ['of another kind', other, other],
      ['of another browser', mine, { ...mine, preSession: theirs.preSession }],
      ['without a browser', mine, { ...mine, preSession: null as unknown as string }],
      ['of another challenge', theirs, { ...theirs, challenge: newValue() }],
      ['of none', theirs, { ...theirs, challenge: null as unknown as string }],
    ] as const) {
      for (const each of [credential, newValue()]) {
        await committed(login, async () => {
          assert.deepEqual(await begin(login, each, asked), [], said);
        });
        assert.equal(await isKept(client, row), true, said);
      }
    }
    for (const each of [mine, theirs]) {
      await committed(login, async () => {
        assert.equal((await begin(login, credential, each)).length, 1);
      });
    }
  });
});

test('challenge_spend and challenge_mark: each condition of either counts by itself [ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const kind = 'passkey_sign_in';
    const by = randomUUID();
    for (const [name, more] of [
      ['challenge_spend', []],
      ['challenge_mark', [by]],
    ] as const) {
      const of = await kept(login);
      const spent = async (which: string, { challenge, preSession }: Kept): Promise<unknown> =>
        (
          await client.query<{ spent: boolean }>(
            `SELECT platform.${name}($1, $2, $3${more.length === 0 ? '' : ', $4'}) AS spent`,
            [which, challenge, preSession, ...more],
          )
        ).rows[0]?.spent;
      assert.equal(await spent('approval', of), false, name);
      assert.equal(await spent(kind, { ...of, challenge: newValue() }), false, name);
      assert.equal(await spent(kind, { ...of, preSession: newValue() }), false, name);
      const where = `WHERE value_hash = '\\x${sha256(of.challenge).toString('hex')}'`;
      for (const change of ['expires_at = now()', `spent_by = '${randomUUID()}'`]) {
        await inTransaction(client, async () => {
          await client.query(`UPDATE short.challenge SET ${change} ${where}`);
          assert.equal(await spent(kind, of), false, `${name}: ${change}`);
        });
      }
      const beside = await kept(login);
      assert.equal(await spent(kind, of), true, name);
      assert.equal(await spent(kind, of), false, name);
      assert.equal(await isKept(client, beside), true, name);
      // What is marked is there until the sign-in ends, and what is removed is not.
      assert.equal(await isKept(client, of), name === 'challenge_mark');
    }
    const ended = async (which: string | null): Promise<unknown> =>
      (
        await client.query<{ ended: boolean }>('SELECT platform.challenge_end($1) AS ended', [
          which,
        ])
      ).rows[0]?.ended;
    assert.deepEqual([await ended(randomUUID()), await ended(null)], [false, false]);
    assert.deepEqual([await ended(by), await ended(by)], [true, false]);
  });
});

test('session_open and sign_in_failed: a begin that is taken back to a savepoint leaves nothing to end, whoever puts its scope back [ADR-002, ADR-004, ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    const before = await everything(client);
    const of = await kept(login);
    await committed(login, async () => {
      await login.query('SAVEPOINT s');
      assert.equal((await begin(login, one.credential, of)).length, 1);
      const { rows } = await login.query<{ name: string; value: string }>(
        'SELECT name, current_setting(name) AS value FROM unnest($1::text[]) AS s (name)',
        [carrierNames],
      );
      assert.ok(rows.some(({ value }) => value.length > 300));
      await login.query('ROLLBACK TO s');
      for (const { name, value } of rows) {
        await login.query('SELECT set_config($1, $2, true)', [name, value]);
      }
      // The scope is whole again, as far as the settings go.
      for (const statement of [opening(one.credential), failing(one.credential, 'form')]) {
        assert.equal(await attempt(login, statement), notPermitted);
      }
    });
    assert.deepEqual(await everything(client), before);
    assert.equal(await isKept(client, of), true);
    // The same by the superuser, who may ask it: the scope alone would have been believed.
    await inTransaction(client, async () => {
      await client.query('SAVEPOINT s');
      await begin(client, one.credential, of);
      const { rows } = await client.query<{ name: string; value: string }>(
        'SELECT name, current_setting(name) AS value FROM unnest($1::text[]) AS s (name)',
        [carrierNames],
      );
      await client.query('ROLLBACK TO s');
      for (const { name, value } of rows) {
        await client.query('SELECT set_config($1, $2, true)', [name, value]);
      }
      const { rows: stands } = await client.query('SELECT platform.scope_firm() AS firm');
      assert.deepEqual(stands, [{ firm: firmA }]);
      assert.equal(await attempt(client, opening(one.credential)), notPermitted);
    });
  });
});

test('session_open and sign_in_failed: one of them ends a begin, once, in whatever order they are called [SR-P1-013, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const ends = {
      open: (of: string) => opening(of, { counter: 1 }),
      refused: (of: string) => opening(of, { counter: 0 }),
      failed: (of: string) => failing(of, 'signature'),
    };
    const names = ['open', 'refused', 'failed'] as const;
    for (const first of names) {
      const one = await inState(client, {});
      await client.query('UPDATE identity.passkey SET signature_count = 0 WHERE id = $1', [one.id]);
      // So that a counter of 0 is one that did not rise.
      if (first !== 'open') {
        await client.query('UPDATE identity.passkey SET signature_count = 1 WHERE id = $1', [
          one.id,
        ]);
      }
      const of = await kept(login);
      await committed(login, async () => {
        await begin(login, one.credential, of);
        assert.equal(await attempt(login, ends[first](one.credential)), 1, first);
        for (const second of names) {
          assert.equal(
            await attempt(login, ends[second](one.credential)),
            notPermitted,
            `${first}, ${second}`,
          );
        }
      });
      assert.deepEqual(
        (await eventsOf(client, one.account)).map(({ action, reason }) => [action, reason]),
        [
          first === 'open'
            ? ['session.signed_in', null]
            : ['session.sign_in_failed', first === 'failed' ? 'signature' : 'counter'],
        ],
        first,
      );
      assert.equal(
        await numberOf(client, 'identity.session WHERE account_id = $1', [one.account]),
        first === 'open' ? 1 : 0,
      );
      assert.equal(await isKept(client, of), false);
    }
  });
});

test('sign_in_begin: one that is committed without an end leaves its challenge spent until it expires [ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    const before = await everything(client);
    const of = await kept(login);
    await committed(login, async () => {
      assert.equal((await begin(login, credential, of)).length, 1);
    });
    assert.equal(await isKept(client, of), true);
    for (const each of [credential, newValue()]) {
      await committed(login, async () => {
        assert.deepEqual(await begin(login, each, of), []);
        assert.equal(await attempt(login, opening(credential)), notPermitted);
      });
    }
    assert.equal(await isKept(client, of), true);
    await client.query(
      `UPDATE short.challenge SET expires_at = now() - interval '1 second' WHERE value_hash = $1`,
      [sha256(of.challenge)],
    );
    await kept(login);
    assert.equal(await isKept(client, of), false);
    assert.deepEqual(await everything(client), before);
  });
});

test('session_open: an account that is suspended at the same moment has no active session once both are done [ST-P1-001, FR-P1-153, ADR-055, LD-231]', async () => {
  await withBoth(async (client, login) => {
    await unhurried(login);
    await asSuperuser(async (other) => {
      await unhurried(other);
      // As the function of a suspension will: the account first, then its sessions.
      const suspend = async (account: string): Promise<void> => {
        await other.query(`UPDATE identity.account SET state = 'suspended' WHERE id = $1`, [
          account,
        ]);
        await other.query(
          `UPDATE identity.session SET state = 'ended', ended_at = clock_timestamp(), end_cause = 'account_suspended'
            WHERE account_id = $1 AND state = 'active'`,
          [account],
        );
      };
      // The suspension first: the begin waits for it, and the open finds it.
      const late = await inState(client, {});
      const of = await kept(login);
      await other.query('BEGIN');
      await suspend(late.account);
      await login.query('BEGIN');
      const waits = begin(login, late.credential, of);
      await waitersOf(client, 1);
      await other.query('COMMIT');
      assert.equal((await waits).length, 1);
      assert.equal(await open(login, late.credential), null);
      await login.query('COMMIT');
      assert.deepEqual(
        (await eventsOf(client, late.account)).map(({ reason }) => reason),
        ['account_state'],
      );

      // The sign-in first: the suspension waits from the begin on, and ends the session.
      const early = await inState(client, {});
      const again = await kept(login);
      await login.query('BEGIN');
      await begin(login, early.credential, again);
      const suspends = suspend(early.account);
      await waitersOf(client, 1);
      const opened = await open(login, early.credential);
      await login.query('COMMIT');
      await suspends;
      assert.equal(await standing(client, opened ?? ''), 'ended account_suspended t');
      for (const { account } of [late, early]) {
        assert.equal(
          await numberOf(client, "identity.session WHERE account_id = $1 AND state = 'active'", [
            account,
          ]),
          0,
        );
      }
      // Two sign-ins of one account, each with its own passkey, wait for nobody.
      const [mine, second] = [await passkey(client), await passkey(client)];
      const [a, b] = [await kept(login), await kept(login)];
      await asSignIn(async (beside) => {
        await login.query('BEGIN');
        await begin(login, mine.credential, a);
        await committed(beside, async () => {
          await begin(beside, second.credential, b);
          assert.ok((await open(beside, second.credential)) !== null);
        });
        await login.query('COMMIT');
      });
    });
  });
});

test('sign_in_begin: of 100 with one challenge one gets the row [SR-P1-019, ADR-056, LD-231]', async () => {
  // The login may have 4 connections, and the server 100: 50 at once, each of them twice, as
  // the login.
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    const of = await kept(login);
    const found = await Promise.all(
      Array.from({ length: 50 }, () =>
        asSuperuser(async (one) => {
          await unhurried(one);
          await one.query('SET ROLE rcm_sign_in');
          let found = 0;
          for (let each = 0; each < 2; each += 1) {
            found += await committed(one, async () => {
              const rows = await begin(one, credential, of);
              if (rows.length === 1) {
                // The others wait for this one, which ends only when they do.
                await waitersOf(client, 40);
              }
              return rows.length;
            });
          }
          return found;
        }),
      ),
    );
    assert.equal(
      found.reduce((sum, each) => sum + each, 0),
      1,
    );
  });
});

/** Until so many connections wait for a lock of another one. */
async function waitersOf(client: Client, atLeast: number): Promise<void> {
  const from = performance.now();
  for (;;) {
    const n = await numberOf(
      client,
      "pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (n >= atLeast) return;
    assert.ok(performance.now() - from < 60_000, `${String(n)} wait`);
    await new Promise((next) => setTimeout(next, 10));
  }
}

test('sign_in_failed: it leaves the reason in one event, the challenge spent, the counter as it was and no session [SR-P1-013, FR-P3-003, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const reasons = [
      ...['origin', 'relying_party', 'challenge', 'user_verification', 'signature'],
      ...['counter', 'backup', 'form', 'algorithm', 'account_state'],
    ];
    for (const why of reasons) {
      const one = await inState(client, {});
      const of = await kept(login);
      const session = await committed(login, async () => {
        await begin(login, one.credential, of);
        await login.query(failing(one.credential, why));
      }).then(async () => {
        const [event] = await eventsOf(client, one.account);
        return event?.session;
      });
      assert.deepEqual(await eventsOf(client, one.account), [
        {
          ...{ action: 'session.sign_in_failed', outcome: 'failed', reason: why, type: 'account' },
          ...{ record: one.account, session, address, roles: null, detail: null },
        },
      ]);
      assert.equal(await isKept(client, of), false);
      assert.equal(
        await numberOf(client, 'identity.session WHERE account_id = $1', [one.account]),
        0,
      );
      assert.equal(
        await numberOf(
          client,
          'identity.passkey WHERE id = $1 AND signature_count = 0 AND last_used_at IS NULL AND version = 1',
          [one.id],
        ),
        1,
      );
    }
    // Another word, or none, is a mistake of the program and no reason.
    const one = await passkey(client);
    const before = await everything(client);
    for (const why of ['Origin', 'other', '', null]) {
      const of = await kept(login);
      await inTransaction(login, async () => {
        await begin(login, one.credential, of);
        assert.equal(await attempt(login, failing(one.credential, why)), '22023', String(why));
      });
    }
    const of = await kept(login);
    await inTransaction(login, async () => {
      await begin(login, one.credential, of);
      assert.equal(await attempt(login, failing(one.credential, 'form', null)), '22004');
    });
    assert.deepEqual(await everything(client), before);
  });
});

test('sign_in_begin: an unknown credential gives nothing, spends the challenge, and leaves no event and no scope [FR-P1-016, SR-P1-012, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const before = await everything(client);
    for (const credential of [newValue(), '', null]) {
      const of = await kept(login);
      await committed(login, async () => {
        assert.deepEqual(await begin(login, credential, of), []);
        for (const statement of [opening(credential), failing(credential, 'form')]) {
          assert.equal(await attempt(login, statement), notPermitted);
        }
      });
      assert.equal(await isKept(client, of), false);
      // The same by the superuser, who may ask whose scope it is.
      const again = await kept(login);
      await inTransaction(client, async () => {
        await begin(client, credential, again);
        const { rows } = await client.query('SELECT platform.scope_firm() AS firm');
        assert.deepEqual(rows, [{ firm: null }]);
      });
    }
    assert.deepEqual(await everything(client), before);
  });
});

test('sign_in_begin: where the challenge is gone no scope is left, and nothing opens or fails in that transaction [ADR-002, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    const never = { challenge: newValue(), preSession: newValue() };
    const before = await everything(client);
    await committed(login, async () => {
      assert.deepEqual(await begin(login, credential, never), []);
      assert.equal(await attempt(login, opening(credential)), notPermitted);
      assert.equal(await attempt(login, failing(credential, 'form')), notPermitted);
      // Nor does a second begin make good of it, with a challenge that is there.
      assert.equal(await attempt(login, beginning(credential, await keptBeside())), '25001');
    });
    await inTransaction(client, async () => {
      assert.deepEqual(await begin(client, credential, never), []);
      const { rows } = await client.query(
        `SELECT platform.scope_firm() AS firm, platform.scope_purpose() AS purpose,
                coalesce(current_setting('rcm.scope_head', true), '') AS head`,
      );
      assert.deepEqual(rows, [{ firm: null, purpose: null, head: '' }]);
    });
    assert.deepEqual(await everything(client), before);
  });
});
const keptBeside = (): Promise<Kept> => asSignIn((login) => kept(login));

test('sign_in_begin: its scope is of the firm, the account and a session to come, with the passkey in its purpose and no right [ADR-002, LD-214, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    const of = await kept(login);
    await inTransaction(client, async () => {
      assert.equal((await begin(client, one.credential, of)).length, 1);
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT platform.scope_firm() AS firm, platform.scope_account() AS account,
                platform.scope_kind() AS kind, platform.scope_origin() AS origin,
                platform.scope_all() AS "all", platform.scope_practices() AS practices,
                current_setting('rcm.scope_permissions') AS permissions,
                platform.scope_session() IS NOT NULL AS "hasSession",
                platform.scope_purpose() AS purpose`,
      );
      assert.deepEqual(rows, [
        {
          ...{ firm: firmA, account: me, kind: 'staff', origin: 'platform', all: false },
          ...{ practices: [], permissions: '', hasSession: true },
          purpose: `session.open.${one.id.replaceAll('-', '')}`,
        },
      ]);
    });
  });
});

test('sign_in_begin: it is the first of its transaction, and of one that reads what is committed [ADR-002, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const { credential } = await passkey(client);
    for (const each of [credential, newValue()]) {
      const of = await kept(login);
      await inTransaction(login, async () => {
        await login.query('SELECT pg_current_xact_id()');
        assert.equal(await attempt(login, beginning(each, of)), '25001');
      });
      await inTransaction(login, async () => {
        await login.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        assert.equal(await codeOf(login.query(beginning(each, of))), '25001');
      });
      assert.equal(await isKept(client, of), true);
    }
  });
});

test('session_open: two sign-ins with one passkey at once wait for each other, and the counter rises for both [FR-P1-010, ADR-055, LD-231]', async () => {
  await withBoth(async (client, first) => {
    await asSignIn(async (second) => {
      for (const each of [first, second]) await unhurried(each);
      for (const [before, one, two, opens] of [
        [0, 0, 0, true],
        [4, 5, 6, true],
        [4, 6, 6, false],
        [4, 6, 5, false],
        [0, 3, 0, false],
      ] as const) {
        const said = [before, one, two].join();
        const mine = await inState(client, {});
        await client.query('UPDATE identity.passkey SET signature_count = $2 WHERE id = $1', [
          mine.id,
          before,
        ]);
        const [a, b] = [await kept(first), await kept(first)];
        await first.query('BEGIN');
        await begin(first, mine.credential, a);
        await second.query('BEGIN');
        const waits = begin(second, mine.credential, b);
        await waitersOf(client, 1);
        assert.ok((await open(first, mine.credential, { counter: one })) !== null, said);
        await first.query('COMMIT');
        // What it is told after the wait is what the first one wrote.
        assert.equal((await waits)[0]?.signature_count, String(one), said);
        assert.equal((await open(second, mine.credential, { counter: two })) !== null, opens, said);
        await second.query('COMMIT');
        const events = await eventsOf(client, mine.account);
        assert.deepEqual(
          events.map(({ action, reason }) => [action, reason]),
          [
            ['session.signed_in', null],
            opens ? ['session.signed_in', null] : ['session.sign_in_failed', 'counter'],
          ],
          said,
        );
        assert.equal(
          await numberOf(client, 'identity.session WHERE account_id = $1', [mine.account]),
          opens ? 2 : 1,
        );
        assert.equal(
          await numberOf(client, 'identity.passkey WHERE id = $1 AND signature_count = $2', [
            mine.id,
            opens ? two : one,
          ]),
          1,
          said,
        );
      }
    });
  });
});

test('session_open: the counter rises, or it and the one that is stored are 0 [SR-P1-019, LD-231]', async () => {
  await withBoth(async (client, login) => {
    for (const [stored, sent, opens] of [
      [0, 0, true],
      [0, 1, true],
      [7, 8, true],
      [7, 4_294_967_295, true],
      [7, 7, false],
      [7, 6, false],
      [7, 0, false],
      [0, -1, false],
    ] as const) {
      const one = await inState(client, {});
      await client.query('UPDATE identity.passkey SET signature_count = $2 WHERE id = $1', [
        one.id,
        stored,
      ]);
      const said = `${String(stored)} ${String(sent)}`;
      assert.equal((await signIn(login, one, { counter: sent })) !== null, opens, said);
      const [event, ...more] = await eventsOf(client, one.account);
      assert.deepEqual(
        [event?.action, event?.reason, event?.outcome, event?.address, more.length],
        opens
          ? ['session.signed_in', null, 'done', address, 0]
          : ['session.sign_in_failed', 'counter', 'failed', address, 0],
        said,
      );
      assert.equal(
        await numberOf(client, 'identity.passkey WHERE id = $1 AND signature_count = $2', [
          one.id,
          opens ? sent : stored,
        ]),
        1,
        said,
      );
    }
  });
});

test('session_open: an account that may not sign in, or a firm that is closed, opens no session and leaves the reason [ST-P1-001, FR-P1-035, SR-P1-013, LD-231]', async () => {
  await withBoth(async (client, login) => {
    for (const [account, firm] of [
      ...states.map((state) => [{ state }, 'active'] as const),
      [{ kind: 'client_user' }, 'active'],
      [{ kind: 'restoration' }, 'active'],
      [{}, 'closed'],
    ] as const) {
      const said = `${JSON.stringify(account)} ${firm}`;
      const one = await inState(client, account, firm);
      const old = await session(client, { account: one.account, firm: await firmOf(client, one) });
      assert.equal(await signIn(login, one, { counter: 3, old: old.token }), null, said);
      const [event, ...more] = await eventsOf(client, one.account);
      assert.deepEqual(
        [event?.action, event?.reason, event?.outcome, event?.address, event?.record, more.length],
        ['session.sign_in_failed', 'account_state', 'failed', address, one.account, 0],
        said,
      );
      assert.equal(
        await numberOf(client, 'identity.session WHERE account_id = $1', [one.account]),
        1,
        said,
      );
      assert.equal(await standing(client, old.id), 'active', said);
      assert.equal(
        await numberOf(client, 'identity.passkey WHERE id = $1 AND version = 1', [one.id]),
        1,
        said,
      );
    }
    for (const firm of ['setup', 'suspended_contract', 'suspended_security', 'leaving']) {
      assert.ok((await signIn(login, await inState(client, {}, firm))) !== null, firm);
    }
  });
});
const firmOf = async (client: Client, { id }: Passkey): Promise<string> =>
  (
    await client.query<{ firm: string }>(
      'SELECT firm_id AS firm FROM identity.passkey WHERE id = $1',
      [id],
    )
  ).rows[0]?.firm ?? '';

test('session_open: it ends the session of the old token where that is an active one of the same account, and no other [FR-P1-141, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const mine = await passkey(client);
    const [old, beside] = [await session(client), await session(client)];
    const detailOf = async (id: string | null): Promise<unknown> =>
      (
        await client.query<{ detail: unknown }>(
          'SELECT detail FROM audit.event WHERE session_id = $1',
          [id],
        )
      ).rows.map(({ detail }) => detail);
    // One whose last use is ahead of the clock ends no earlier than that.
    const ahead = await session(client, { ahead: 30 });
    for (const { id, token } of [old, ahead]) {
      const opened = await signIn(login, mine, { old: token });
      assert.equal(await standing(client, id), 'ended signed_in_again t');
      assert.deepEqual(await detailOf(opened), [{ ended_session: id }]);
    }
    assert.equal(await standing(client, beside.id), 'active');

    const [theirs, ofFirmB, over] = [
      await session(client, { account: colleague }),
      await session(client, { account: elsewhere, firm: firmB }),
      await session(client, { ended: true }),
    ];
    // One hash that two firms hold: that of the account's own firm alone is this account's.
    const twin = await session(client);
    await client.query(
      `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at,
         last_activity_at, last_authenticated_at, state)
       VALUES ($1, $2, $3, now(), now(), now(), 'active')`,
      [firmB, elsewhere, sha256(twin.token)],
    );
    for (const token of [theirs.token, ofFirmB.token, over.token, newValue(), '', 'garbage\n']) {
      // The one event of the sign-in, which names no session as ended.
      assert.deepEqual(await detailOf(await signIn(login, mine, { old: token })), [null]);
    }
    assert.deepEqual(
      await Promise.all([theirs, ofFirmB, over, beside].map(({ id }) => standing(client, id))),
      ['active', 'active', 'ended signed_out t', 'active'],
    );
    // The person of the second firm signs in: what is found by the hash alone could be either.
    const ofB = await passkey(client, { account: elsewhere, firm: firmB });
    assert.ok((await signIn(login, ofB, { old: twin.token })) !== null);
    const { rows } = await client.query<{ firm: string; state: string }>(
      'SELECT firm_id AS firm, state FROM identity.session WHERE identifier_hash = $1 ORDER BY firm_id',
      [sha256(twin.token)],
    );
    assert.deepEqual(rows, [
      { firm: firmA, state: 'active' },
      { firm: firmB, state: 'ended' },
    ]);
  });
});

test('session_open and sign_in_failed: without a begin, or for another credential than the one begun, both refuse [ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const [one, other, theirs] = [
      await passkey(client),
      // Of the same account: the scope alone would not tell the two apart.
      await passkey(client),
      await passkey(client, { account: elsewhere, firm: firmB }),
    ];
    const before = await everything(client);
    const refused = async (credential: string | null): Promise<void> => {
      for (const statement of [opening(credential), failing(credential, 'form')]) {
        assert.equal(await attempt(login, statement), notPermitted);
      }
    };
    await inTransaction(login, () => refused(one.credential));
    const of = await kept(login);
    await committed(login, async () => {
      await begin(login, one.credential, of);
      for (const credential of [other.credential, theirs.credential, newValue(), '', null]) {
        await refused(credential);
      }
    });
    // Neither does a begin of the transaction before count.
    await inTransaction(login, () => refused(one.credential));
    // Nor a scope that something else opened, whoever would run them under it.
    for (const purpose of [
      'session.open',
      '',
      `session.open.${one.id.replaceAll('-', '').slice(1)}`,
    ]) {
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, account: me, purpose }));
        for (const statement of [opening(one.credential), failing(one.credential, 'form')]) {
          assert.equal(await attempt(client, statement), notPermitted, purpose);
        }
      });
    }
    assert.deepEqual(await everything(client), before);
  });
});

test('session_open: a second one in its transaction opens nothing more [ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await inState(client, {});
    const of = await kept(login);
    await committed(login, async () => {
      await begin(login, one.credential, of);
      assert.equal(await attempt(login, opening(one.credential, { counter: 1 })), 1);
      assert.equal(await attempt(login, opening(one.credential, { counter: 2 })), notPermitted);
    });
    assert.equal(
      await numberOf(client, 'identity.session WHERE account_id = $1', [one.account]),
      1,
    );
  });
});

test('session_open: a token of another form or one that is there, and a value that is missing or of no list, are refused before anything is written [SR-P1-008, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    const [there, ofFirmB] = [
      await session(client, { ended: true }),
      await session(client, { account: elsewhere, firm: firmB }),
    ];
    const before = await everything(client);
    const token = newValue();
    for (const [more, code] of [
      [{ token: null }, '22023'],
      [{ token: '' }, '22023'],
      [{ token: token.slice(1) }, '22023'],
      [{ token: `${token}A` }, '22023'],
      [{ token: `${token}\n` }, '22023'],
      [{ token: `${token.slice(1)}+` }, '22023'],
      [{ token: there.token }, '23505'],
      [{ token: ofFirmB.token }, '23505'],
      [{ counter: null }, '22004'],
      [{ synced: null }, '22004'],
      [{ source: null }, '22004'],
      [{ device: 'fridge' }, '23514'],
    ] as const) {
      const of = await kept(login);
      await committed(login, async () => {
        await begin(login, one.credential, of);
        assert.equal(
          await attempt(login, opening(one.credential, more)),
          code,
          JSON.stringify(Object.keys(more)),
        );
      });
    }
    assert.deepEqual(await everything(client), before);
  });
});

test('session_open: an address of either family and each kind of device is kept as it is given [FR-P1-023, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    for (const [source, device] of [
      ['203.0.113.9', 'desktop'],
      ['2001:db8::7', 'tablet'],
      ['::ffff:203.0.113.9', 'unknown'],
      ['198.51.100.1', null],
    ] as const) {
      const id = await signIn(login, one, { source, device });
      const { rows } = await client.query(
        `SELECT source_address = $2::inet AS "isSource", device_type AS device,
                (SELECT e.source_address = $2::inet FROM audit.event e WHERE e.session_id = s.id) AS "isOfEvent"
           FROM identity.session s WHERE id = $1`,
        [id, source],
      );
      assert.deepEqual(rows, [{ isSource: true, device, isOfEvent: true }], source);
    }
  });
});

test('sign_in_begin: a credential that two firms hold is of nobody [FR-P2-001, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    await passkey(client, { account: elsewhere, firm: firmB, credential: one.credential });
    const of = await kept(login);
    await committed(login, async () => {
      assert.deepEqual(await begin(login, one.credential, of), []);
    });
    assert.equal(await isKept(client, of), false);
    // Within one firm it cannot be there twice.
    assert.equal(
      await codeOf(passkey(client, { account: colleague, credential: one.credential })),
      '23505',
    );
  });
});

test('challenge_keep: with 10,000 live challenges it refuses, expired ones do not count, and what is there still signs in [ADR-056, LD-231]', async (t) => {
  t.after(() => asSuperuser((client) => client.query('DELETE FROM short.challenge')));
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    await client.query('DELETE FROM short.challenge');
    const of = await kept(login);
    const fill = (from: number, to: number, time: string): Promise<unknown> =>
      client.query(
        `INSERT INTO short.challenge (kind, value_hash, pre_session_hash, expires_at)
         SELECT 'passkey_sign_in', sha256(convert_to($3 || n, 'UTF8')), sha256('invented'), now() + $3::interval
           FROM generate_series($1::int, $2::int) n`,
        [from, to, time],
      );
    await fill(1, 50, '-1 second');
    await fill(1, 9998, '1 minute');
    const last = await kept(login);
    assert.equal(await codeOf(kept(login)), '53400');
    await committed(login, async () => {
      assert.equal((await begin(login, one.credential, of)).length, 1);
      assert.ok((await open(login, one.credential)) !== null);
    });
    // One is spent, so one more finds room.
    await kept(login);
    assert.equal(await codeOf(kept(login)), '53400');
    assert.equal(await isKept(client, last), true);
  });
});

test('challenge_keep: each removes what is past its time, up to 100, so the table does not grow [ADR-056, LD-231]', async (t) => {
  t.after(() => asSuperuser((client) => client.query('DELETE FROM short.challenge')));
  await withBoth(async (client, login) => {
    await client.query('DELETE FROM short.challenge');
    const fill = (many: number, time: string): Promise<unknown> =>
      client.query(
        `INSERT INTO short.challenge (kind, value_hash, pre_session_hash, expires_at)
         SELECT 'passkey_sign_in', sha256(uuid_send(gen_random_uuid())), sha256('invented'), now() + $2::interval
           FROM generate_series(1, $1::int)`,
        [many, time],
      );
    const there = (): Promise<number> => numberOf(client, 'short.challenge');
    await fill(150, '-1 second');
    const live = await kept(login);
    assert.equal(await there(), 51);
    await kept(login);
    assert.equal(await there(), 2);
    assert.equal(await isKept(client, live), true);

    // 30,000 of them, in three times 5 minutes that are each as full as they can be. The last
    // 200 of each are kept by the function, the others put there: a call counts what is live, and
    // so many of them would take a minute.
    for (let time = 0; time < 3; time += 1) {
      await client.query(`UPDATE short.challenge SET expires_at = now() - interval '1 second'`);
      await fill(9_800, '5 minutes');
      for (let each = 0; each < 200; each += 1) await kept(login);
      assert.equal(await there(), 10_000);
    }
  });
});

test('challenge_keep: two at once wait neither for each other nor for what holds an old one [ADR-055, ADR-056, LD-231]', async (t) => {
  t.after(() => asSuperuser((client) => client.query('DELETE FROM short.challenge')));
  await withBoth(async (client, one) => {
    await asSignIn(async (two) => {
      const [old, older] = [await kept(one), await kept(one)];
      await client.query(`UPDATE short.challenge SET expires_at = now() - interval '1 second'`);
      await one.query('BEGIN');
      const first = await kept(one);
      // The first has removed both and is not done; the login waits 300 ms for a lock at most.
      const second = await kept(two);
      await one.query('COMMIT');
      for (const [each, isThere] of [
        [old, false],
        [older, false],
        [first, true],
        [second, true],
      ] as const) {
        assert.equal(await isKept(client, each), isThere);
      }
    });
  });
});

test('challenge_keep: what is no challenge, no pre-session value or no kind is refused, and one that is there [ADR-056, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const before = await numberOf(client, 'short.challenge');
    const [good, other] = [newValue(), newValue()];
    for (const wrong of [null, '', good.slice(1), `${good}A`, `${good}\n`, `${good.slice(1)}=`]) {
      assert.equal(
        await codeOf(login.query(keeping(wrong, other))),
        '22023',
        String(wrong?.length),
      );
      assert.equal(
        await codeOf(login.query(keeping(other, wrong))),
        '22023',
        String(wrong?.length),
      );
    }
    assert.equal(await codeOf(login.query(keeping(good, other, 'another'))), '23514');
    assert.equal(await numberOf(client, 'short.challenge'), before);
    await login.query(keeping(good, other));
    assert.equal(await codeOf(login.query(keeping(good, newValue()))), '23505');
  });
});

test('session rights: the sign-in login runs its four functions and reaches nothing else, and no other login runs one [SR-P2-020, ADR-003, ADR-004, LD-231]', async () => {
  const four = [
    'platform.challenge_keep(text,text,text)',
    'platform.session_open(text,bigint,boolean,text,text,inet,text)',
    'platform.sign_in_begin(text,text,text)',
    'platform.sign_in_failed(text,text,inet)',
  ];
  const inner = [
    'platform.challenge_end(uuid)',
    'platform.challenge_mark(text,text,text,uuid)',
    'platform.challenge_spend(text,text,text)',
    'platform.passkey_hold(uuid)',
    'platform.session_add(uuid,bigint,boolean,bytea,uuid,inet,text)',
    'platform.signer_hold(uuid)',
  ];
  await asSuperuser(async (client) => {
    const { rows: all } = await client.query<{ login: string; runs: string }>(
      `SELECT l.login, p.oid::regprocedure::text AS runs
         FROM unnest($1::text[]) AS l (login), pg_proc p
        WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
          AND has_function_privilege(l.login, p.oid, 'EXECUTE') ORDER BY 2`,
      [logins.map(({ name }) => name)],
    );
    assert.deepEqual(
      all.filter(({ login }) => login === 'rcm_sign_in').map(({ runs }) => runs),
      four,
    );
    assert.deepEqual(
      all.filter(
        ({ login, runs }) => login !== 'rcm_sign_in' && [...four, ...inner].includes(runs),
      ),
      [],
    );
    const { rows: made } = await client.query<{ said: string }>(
      `SELECT p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner) || ' ' || p.prosecdef || ' '
              || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') || ' '
              || (SELECT string_agg(a.grantee::regrole::text, ',') FROM aclexplode(p.proacl) a
                   WHERE a.grantee <> p.proowner) AS said
         FROM pg_proc p WHERE p.oid = ANY ($1::regprocedure[]) ORDER BY 1`,
      [[...four, ...inner]],
    );
    const path = 'search_path=pg_catalog, pg_temp';
    assert.deepEqual(
      made.map(({ said }) => said),
      [
        `platform.challenge_end(uuid) rcm_owner_short true v ${path} rcm_owner_scope`,
        `platform.challenge_keep(text,text,text) rcm_owner_short true v ${path} rcm_sign_in`,
        `platform.challenge_mark(text,text,text,uuid) rcm_owner_short true v ${path} rcm_owner_scope`,
        `platform.challenge_spend(text,text,text) rcm_owner_short true v ${path} rcm_owner_scope`,
        `platform.passkey_hold(uuid) rcm_owner_session true v ${path} rcm_owner_scope`,
        `platform.session_add(uuid,bigint,boolean,bytea,uuid,inet,text) rcm_owner_session true v ${path} rcm_owner_scope`,
        `platform.session_open(text,bigint,boolean,text,text,inet,text) rcm_owner_scope true v ${path} rcm_sign_in`,
        `platform.sign_in_begin(text,text,text) rcm_owner_scope true v ${path} rcm_sign_in`,
        `platform.sign_in_failed(text,text,inet) rcm_owner_scope true v ${path} rcm_sign_in`,
        `platform.signer_hold(uuid) rcm_owner_access true v ${path} rcm_owner_scope`,
      ],
    );
    const one = await passkey(client);
    await asSignIn(async (login) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`,
      );
      assert.ok(rows.some(({ name }) => name === 'short.challenge'));
      assert.ok(rows.some(({ name }) => name === 'identity.passkey'));
      const of = await kept(login);
      await inTransaction(login, async () => {
        // Under the scope that a begin leaves in its transaction as well.
        assert.equal((await begin(login, one.credential, of)).length, 1);
        for (const { name } of rows) {
          assert.equal(await attempt(login, `SELECT FROM ${name}`), notPermitted, name);
        }
        for (const statement of [
          'SELECT platform.scope_firm()',
          'SELECT platform.scope_purpose()',
          'SELECT platform.scope_checked()',
          `SELECT platform.scope_write('${firmA}', '${me}', 'staff', 'person', true, '{}', '{}', '{}', uuidv7(), '')`,
          `SELECT platform.scope_begin('x')`,
          `SELECT platform.session_resolve('x', 'staff', false)`,
          `SELECT platform.session_end(uuidv7())`,
          `SELECT platform.audit_append('session.signed_in', 'done')`,
          `SELECT platform.challenge_spend('passkey_sign_in', 'x', 'x')`,
          `SELECT platform.challenge_mark('passkey_sign_in', 'x', 'x', uuidv7())`,
          'SELECT platform.challenge_end(uuidv7())',
          `SELECT platform.signer_hold('${me}')`,
          `SELECT * FROM platform.passkey_hold('${one.id}')`,
          `SELECT platform.session_add('${one.id}', 1, false, sha256('x'), NULL, '${address}', NULL)`,
          `INSERT INTO identity.session (firm_id) VALUES ('${firmA}')`,
          'UPDATE identity.passkey SET signature_count = 0',
          'DELETE FROM short.challenge',
          'SET ROLE rcm_owner_scope',
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, statement);
        }
      });
    });
    for (const { name } of logins) {
      await as(name, (login) =>
        inTransaction(login, async () => {
          for (const statement of [
            'SELECT credential_identifier FROM identity.passkey',
            'SELECT value_hash FROM short.challenge',
            'SELECT identifier_hash FROM identity.session',
          ]) {
            assert.equal(await attempt(login, statement), notPermitted, `${name}: ${statement}`);
          }
        }),
      );
    }
  });
});

test('session rights: each owner holds what its functions write, of the firm of the scope, and nothing beside it [FR-P2-001, ADR-002, ADR-003, LD-231]', async () => {
  await asSuperuser(async (client) => {
    const { rows } = await client.query<{ held: string }>(
      `SELECT DISTINCT grantee || ' ' || privilege_type || ' ' || table_schema || '.' || table_name
              || CASE WHEN privilege_type = 'UPDATE' THEN '.' || column_name ELSE '' END AS held
         FROM information_schema.column_privileges
        WHERE grantee IN ('rcm_owner_short', 'rcm_owner_session', 'rcm_owner_scope', 'rcm_sign_in')
          AND (table_schema = 'short' OR table_name = 'passkey'
               OR (table_name = 'session' AND privilege_type <> 'SELECT')
               OR grantee IN ('rcm_owner_short', 'rcm_sign_in'))
       UNION ALL
       SELECT grantee || ' ' || privilege_type || ' ' || table_schema || '.' || table_name
         FROM information_schema.table_privileges
        WHERE grantee LIKE 'rcm%' AND grantee <> 'rcm_owner_tables' AND privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE')
          AND (table_schema = 'short' OR table_name IN ('passkey', 'session'))
        ORDER BY 1`,
    );
    const every = (what: string): string[] =>
      ['expires_at', 'id', 'kind', 'pre_session_hash', 'spent_by', 'value_hash'].map(
        (name) => `${what}.${name}`,
      );
    assert.deepEqual(
      rows.map(({ held }) => held),
      [
        'rcm_owner_scope SELECT identity.passkey',
        'rcm_owner_scope UPDATE identity.session.last_activity_at',
        'rcm_owner_session INSERT identity.session',
        'rcm_owner_session SELECT identity.passkey',
        'rcm_owner_session UPDATE identity.passkey.backup_state',
        'rcm_owner_session UPDATE identity.passkey.last_used_at',
        'rcm_owner_session UPDATE identity.passkey.signature_count',
        'rcm_owner_session UPDATE identity.passkey.version',
        'rcm_owner_session UPDATE identity.session.end_cause',
        'rcm_owner_session UPDATE identity.session.ended_at',
        'rcm_owner_session UPDATE identity.session.state',
        'rcm_owner_short DELETE short.challenge',
        'rcm_owner_short INSERT short.challenge',
        'rcm_owner_short SELECT short.challenge',
        ...every('rcm_owner_short UPDATE short.challenge'),
      ],
    );
    const [mine, theirs] = [
      await passkey(client),
      await passkey(client, { account: elsewhere, firm: firmB }),
    ];
    const adds = (firm: string, account: string) => ({
      text: `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at,
               last_activity_at, last_authenticated_at, state)
             VALUES ($1, $2, $3, now(), now(), now(), 'active')`,
      values: [firm, account, randomBytes(32)],
    });
    const moves = (id: string): string =>
      `UPDATE identity.passkey SET signature_count = 9 WHERE id = '${id}'`;
    for (const [scope, own] of [
      [opens({ firm: firmA, account: me, origin: 'platform' }), true],
      [null, false],
    ] as const) {
      await inTransaction(client, async () => {
        if (scope !== null) await client.query(scope);
        await client.query('SET LOCAL ROLE rcm_owner_session');
        assert.equal(await attempt(client, moves(mine.id)), own ? 1 : 0);
        assert.equal(await attempt(client, moves(theirs.id)), 0);
        assert.equal(await attempt(client, adds(firmA, me)), own ? 1 : notPermitted);
        assert.equal(await attempt(client, adds(firmB, elsewhere)), notPermitted);
        assert.equal(
          await attempt(client, 'SELECT identifier_hash FROM identity.session'),
          notPermitted,
        );
      });
    }
  });
});

test('passkey_hold and session_add: neither reaches a passkey or a session of another firm or account, without the policies too [FR-P2-001, ADR-002, LD-231]', async () => {
  await withBoth(async (client) => {
    const mine = await passkey(client);
    const beside = await passkey(client, { account: colleague });
    const theirs = await passkey(client, { account: elsewhere, firm: firmB });
    const [ofColleague, ofFirmB] = [
      await session(client, { account: colleague }),
      await session(client, { account: elsewhere, firm: firmB }),
    ];
    const { rows: stood } = await client.query<{ wall: string; qual: string }>(
      `SELECT format('ALTER POLICY %I ON identity.%I USING ', policyname, tablename) AS wall, qual
         FROM pg_policies WHERE (tablename, policyname) IN
              (('passkey', 'rcm_owner_session_select'), ('passkey', 'rcm_owner_session_update'),
               ('session', 'rcm_owner_session_update'))`,
    );
    assert.equal(stood.length, 3);
    const add = (of: Passkey, ended: string | null = null) => ({
      text: 'SELECT added, ended FROM platform.session_add($1, 1, false, $2, $3, $4, NULL)',
      values: [of.id, randomBytes(32), ended, address],
    });
    const under = async (work: () => Promise<void>): Promise<void> =>
      inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, account: me, origin: 'platform' }));
        await work();
      });
    try {
      for (const { wall } of stood) await client.query(`${wall}(true)`);
      await under(async () => {
        const held = 'SELECT FROM platform.passkey_hold($1)';
        assert.equal((await client.query(held, [mine.id])).rowCount, 1);
        assert.equal((await client.query(held, [theirs.id])).rowCount, 0);
      });
      for (const other of [beside, theirs]) {
        await under(async () => {
          assert.deepEqual((await client.query(add(other))).rows, [{ added: false, ended: null }]);
        });
      }
      for (const { id } of [ofColleague, ofFirmB]) {
        await under(async () => {
          assert.deepEqual((await client.query(add(mine, id))).rows, [
            { added: true, ended: null },
          ]);
          assert.equal(await standing(client, id), 'active');
        });
      }
    } finally {
      for (const { wall, qual } of stood) await client.query(`${wall}(${qual})`);
    }
  });
});

test('session_open: it meets an administrator who ends the sessions of the account, in either order and without a deadlock [FR-P1-151, ADR-055, LD-231]', async () => {
  await withBoth(async (client, login) => {
    await unhurried(login);
    const mine = await passkey(client);
    const by = await session(client, { account: colleague });
    await as('rcm_application', async (people) => {
      await unhurried(people);
      const end = async (): Promise<unknown> => {
        await people.query('SELECT FROM platform.scope_begin($1)', [by.token]);
        return people.query('SELECT platform.sessions_end_of($1)', [me]);
      };
      // The administrator first: the sign-in waits for the row, and finds that it has ended.
      const one = await session(client);
      await people.query('BEGIN');
      await end();
      const waits = signIn(login, mine, { old: one.token });
      await waitersOf(client, 1);
      await people.query('COMMIT');
      const opened = await waits;
      assert.equal(await standing(client, one.id), 'ended ended_by_administrator t');
      assert.equal(await standing(client, opened ?? ''), 'active');
      assert.equal(
        await numberOf(client, 'audit.event WHERE session_id = $1 AND detail IS NULL', [opened]),
        1,
      );

      // The sign-in first: the administrator waits, and ends the rest.
      const [two, beside] = [await session(client), await session(client)];
      const of = await kept(login);
      await login.query('BEGIN');
      await begin(login, mine.credential, of);
      await open(login, mine.credential, { old: two.token });
      await people.query('BEGIN');
      const ends = end();
      await waitersOf(client, 1);
      await login.query('COMMIT');
      await ends;
      await people.query('COMMIT');
      assert.equal(await standing(client, two.id), 'ended signed_in_again t');
      assert.equal(await standing(client, beside.id), 'ended ended_by_administrator t');
    });
  });
});

test('session_open: without its event there is no session, and without its session no event [SR-P1-013, ADR-005, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const one = await inState(client, {});
    const suspended = await inState(client, { state: 'suspended' });
    const before = await everything(client);
    // The writer of events is taken away as the superuser takes it: what cannot be told is not done.
    await client.query(
      `REVOKE EXECUTE ON FUNCTION platform.audit_append(text, text, uuid, text, uuid, uuid, integer, jsonb,
         integer, integer, bytea, uuid, text, integer, jsonb, uuid, uuid, inet, text) FROM rcm_owner_scope`,
    );
    try {
      for (const each of [one, suspended]) {
        assert.equal(await codeOf(signIn(login, each)), notPermitted);
      }
    } finally {
      await client.query(
        `SET ROLE rcm_owner_audit; GRANT EXECUTE ON FUNCTION platform.audit_append(text, text, uuid, text, uuid, uuid,
           integer, jsonb, integer, integer, bytea, uuid, text, integer, jsonb, uuid, uuid, inet, text)
         TO rcm_owner_scope; RESET ROLE`,
      );
    }
    assert.deepEqual(await everything(client), before);
  });
});

test('sign-in: neither a token, a challenge nor a pre-session value stands anywhere in the database, and none in the log [SR-P1-008, SR-P2-020, ADR-004, LD-231]', async () => {
  await withBoth(async (client, login) => {
    const mine = await passkey(client);
    const [token, old] = [newValue(), await session(client)];
    const [spent, waiting] = [await kept(login), await kept(login)];
    const refused = newValue();
    await committed(login, async () => {
      await begin(login, mine.credential, spent);
      await open(login, mine.credential, { token, old: old.token });
    });
    // A refusal is told in the log of a server that tells errors, with its statement.
    await codeOf(login.query(opening(mine.credential, { token: refused })));
    await inTransaction(login, async () => {
      await begin(login, mine.credential, await keptBeside());
      await attempt(login, opening(mine.credential, { token: `${refused}A` }));
    });
    const purpose = `session.open.${mine.id.replaceAll('-', '')}`;
    const values = [token, old.token, refused, spent, waiting].flatMap((value) =>
      typeof value === 'string' ? [value] : [value.challenge, value.preSession],
    );
    const { rows } = await client.query<{ name: string }>(
      `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`,
    );
    const { rows: held } = await client.query(
      rows
        .map(
          ({ name }) => `SELECT '${name}' AS name FROM ${name} AS t, unnest($1::text[]) AS v (value)
             WHERE strpos(t::text, v.value) > 0 OR strpos(t::text, encode(convert_to(v.value, 'UTF8'), 'hex')) > 0
                OR strpos(t::text, encode(decode(translate(v.value, '-_', '+/') || '=', 'base64'), 'hex')) > 0`,
        )
        .join(' UNION ALL '),
      [values],
    );
    assert.deepEqual(held, []);
    // The way to look finds what is there: the hash of the one that waits.
    assert.equal(
      await numberOf(client, 'short.challenge AS t WHERE strpos(t::text, $1) > 0', [
        sha256(waiting.challenge).toString('hex'),
      ]),
      1,
    );
    const { stderr: log } = spawnSync(
      process.env.CONTAINER_CLI ?? 'docker',
      ['logs', server.container],
      {
        encoding: 'utf8',
      },
    );
    assert.match(log, /a session is opened with a token/);
    for (const value of [...values, purpose]) assert.ok(!log.includes(value));
  });
});

test('identity.passkey: each value is of its form, and an account of another firm is refused [FR-P2-001, LD-231]', async () => {
  await asSuperuser(async (client) => {
    const one = await passkey(client);
    await inTransaction(client, async () => {
      const set = async (change: string): Promise<string | number> =>
        attempt(client, `UPDATE identity.passkey SET ${change} WHERE id = '${one.id}'`);
      for (const change of [
        `credential_identifier = repeat('A', 1400)`,
        `public_key = decode(repeat('00', 1024), 'hex')`,
        `authenticator_model = '00000000-0000-0000-0000-000000000000'`,
        `transports = '{}'`,
        `transports = '{ble,cable,hybrid,internal,nfc,smart-card,usb}'`,
        `device_name = repeat('a', 100)`,
        'signature_count = 4294967295',
        'backup_eligible = true, backup_state = true',
      ]) {
        assert.equal(await set(change), 1, change);
      }
      for (const change of [
        `credential_identifier = repeat('A', 1401)`,
        `credential_identifier = ''`,
        `credential_identifier = 'a='`,
        `public_key = decode(repeat('00', 1025), 'hex')`,
        `public_key = ''`,
        `authenticator_model = 'invented'`,
        `transports = '{pigeon}'`,
        `transports = '{NULL}'`,
        `device_name = repeat('a', 101)`,
        `device_name = ''`,
        // What cannot be synced is not.
        'backup_eligible = false, backup_state = true',
        'signature_count = -1',
        'version = 0',
      ]) {
        assert.equal(await set(change), '23514', change);
      }
      assert.equal(await set(`account_id = '${elsewhere}'`), '23503');
    });
  });
});

test('sign-in: its actions, its reasons and the cause of an end are there as soon as the functions are [ADR-005, LD-231]', () => {
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(code || ' ' || class || ' ' || detail_keys::text || ' ' || retired, ',' ORDER BY code COLLATE "C")
         FROM audit.action WHERE code LIKE 'session.sign%'`,
    ),
    'session.sign_in_failed other {} false,session.signed_in other {ended_session} false',
  );
  assert.equal(
    server.sql(database, `SELECT string_agg(code, ' ' ORDER BY code) FROM audit.reason_code`),
    'account_state algorithm backup challenge counter form origin relying_party signature user_verification',
  );
});

test('sign-in: the time of begin and open together is told, and bounded far above it [NF-P1-01, LD-231]', async (t) => {
  await withBoth(async (client, login) => {
    const one = await passkey(client);
    // As on a table in use: other people's passkeys, sessions and challenges are there too.
    await client.query(
      `INSERT INTO identity.passkey (firm_id, account_id, credential_identifier, public_key,
         signature_count, transports, backup_eligible, backup_state)
       SELECT $1, $2, 'filler' || n, 'x', 0, '{}', false, false FROM generate_series(1, 5000) n`,
      [firmA, colleague],
    );
    await client.query('ANALYZE identity.passkey, identity.session, short.challenge');
    const times: number[] = [];
    for (let round = 0; round < 120; round += 1) {
      const of = await kept(login);
      const token = newValue();
      await login.query('BEGIN');
      const from = performance.now();
      await begin(login, one.credential, of);
      await open(login, one.credential, { token });
      times.push(performance.now() - from);
      await login.query('COMMIT');
    }
    const median = times.sort((a, b) => a - b)[60] ?? Infinity;
    t.diagnostic(
      `begin and open: ${median.toFixed(2)} ms at the median of 120, round trips included`,
    );
    // It is to be 5 ms at most, which a busy machine cannot be asked: ten times that is a defect.
    assert.ok(median <= 50, `${median.toFixed(2)} ms`);
  });
});
