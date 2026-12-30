import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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
const uuid = (tail: string): string => `0193b000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB, closed] = [uuid('0a'), uuid('0b'), uuid('0c')];
/** Two users of the first firm, and three that no session opens for; one of each other firm. */
const [me, colleague] = [uuid('c1'), uuid('c2')];
const [stopped, client1, restored] = [uuid('c3'), uuid('c4'), uuid('c5')];
const [elsewhere, ofClosed] = [uuid('d1'), uuid('e1')];

let database: string;
before(async () => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  // By the real run, which makes the months of the events too.
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder, tables });
  server.sql(database, openerSql);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York'),
       ('${closed}', 'closed', NULL, NULL);
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ('${me}', '${firmA}', 'firm_user', 'active'), ('${colleague}', '${firmA}', 'firm_user', 'active'),
       ('${stopped}', '${firmA}', 'firm_user', 'suspended'), ('${client1}', '${firmA}', 'client_user', 'active'),
       ('${restored}', '${firmA}', 'restoration', 'active'),
       ('${elsewhere}', '${firmB}', 'firm_user', 'active'), ('${ofClosed}', '${closed}', 'firm_user', 'active');`,
  );
});

const firmOf: Record<string, string> = { [elsewhere]: firmB, [ofClosed]: closed };
const newToken = (): string => randomBytes(32).toString('base64url');

interface Session {
  id: string;
  token: string;
}
/** Adds a session as the superuser: how long ago its last input and its sign-in were. */
async function session(
  client: Client,
  {
    account = me,
    idle = '0 seconds',
    old = '1 hour',
    token = newToken(),
    ended = false,
  }: { account?: string; idle?: string; old?: string; token?: string; ended?: boolean } = {},
): Promise<Session> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at,
        state, ended_at, end_cause)
     VALUES ($1, $2, $3, clock_timestamp() - $4::interval, clock_timestamp() - $5::interval,
             clock_timestamp() - $4::interval, ${ended ? "'ended', clock_timestamp(), 'signed_out'" : "'active', NULL, NULL"})
     RETURNING id`,
    [firmOf[account] ?? firmA, account, createHash('sha256').update(token).digest(), old, idle],
  );
  return { id: rows[0]?.id ?? '', token };
}

const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asResolver = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_resolve'), work);
const asPeople = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_application'), work);

const resolving = (
  token: string | null,
  activity: boolean | null,
  host: string | null = 'staff',
) => ({
  text: 'SELECT * FROM platform.session_resolve($1, $2, $3)',
  values: [token, host, activity],
});
/** One statement and nothing around it, as the server sends it. */
const resolve = async (
  login: Client,
  token: string | null,
  activity: boolean | null = false,
  host: string | null = 'staff',
): Promise<Record<string, unknown>[]> =>
  (await login.query<Record<string, unknown>>(resolving(token, activity, host))).rows;
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'no refusal';
  } catch (error) {
    return (error as DatabaseError).code ?? String(error);
  }
};

const rowOf = ({ id }: Session, account = me) => ({
  session_id: id,
  firm_id: firmOf[account] ?? firmA,
  account_id: account,
  class: 'staff',
});

interface Standing {
  state: string;
  cause: string | null;
  xmin: string;
  /** Seconds since the last activity, by the database. */
  since: number;
  endedInTime: boolean | null;
}
async function standing(client: Client, { id }: Session): Promise<Standing | undefined> {
  const { rows } = await client.query<Standing>(
    `SELECT state, end_cause AS cause, xmin::text AS xmin,
            extract(epoch FROM clock_timestamp() - last_activity_at)::float8 AS since,
            ended_at >= last_activity_at AS "endedInTime"
       FROM identity.session WHERE id = $1`,
    [id],
  );
  return rows[0];
}
/** Every event whose record or whose session is this one, with all that it says. */
async function eventsOf(client: Client, { id }: Session): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT to_jsonb(e) - ARRAY['id', 'occurred_at', 'record_identifier'] AS said,
            r.subject_id AS record,
            num_nonnulls(e.actor_identifier, e.actor_roles) AS "ofAnActor",
            e.occurred_at BETWEEN clock_timestamp() - interval '1 minute' AND clock_timestamp() AS "isOfNow",
            EXISTS (SELECT FROM audit.event_unsealed u WHERE u.event_id = e.id) AS "isToBeSealed"
       FROM audit.event e
       LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
      WHERE e.session_id = $1 OR r.subject_id = $1 ORDER BY e.id`,
    [id],
  );
  return rows.map((row) => ({
    ...row,
    // What is there, and nothing said of what is not.
    said: Object.fromEntries(
      Object.entries(row.said as Record<string, unknown>).filter(([, value]) => value !== null),
    ),
  }));
}
const limitEvent = (of: Session, cause: string, firm = firmA) => ({
  said: {
    firm_id: firm,
    on_behalf: 'none',
    action: 'session.ended_at_limit',
    record_type: 'session',
    outcome: 'done',
    session_id: of.id,
    part_count: 0,
    detail: { cause },
  },
  record: of.id,
  // Nobody acted: neither a person nor the roles of one.
  ofAnActor: 0,
  isOfNow: true,
  isToBeSealed: true,
});
const limited = (client: Client, firm: string, minutes: number): Promise<unknown> =>
  client.query('UPDATE identity.firm SET idle_limit_minutes = $2 WHERE id = $1', [firm, minutes]);

test('session_resolve: a live session is a row with its three identifiers and its class [ADR-004, SR-P1-013, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const mine = await session(client);
      const theirs = await session(client, { account: elsewhere });
      assert.deepEqual(await resolve(login, mine.token), [rowOf(mine)]);
      assert.deepEqual(await resolve(login, theirs.token, true), [rowOf(theirs, elsewhere)]);
    });
  });
});

test('session_resolve: activity is written when it is one and the last is older than 10 seconds, and never backwards [FR-P1-021, ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      for (const [idle, activity, isWritten] of [
        ['11 seconds', true, true],
        ['14 minutes', true, true],
        ['9 seconds', true, false],
        ['0 seconds', true, false],
        // Ahead of now, and within what a clock that was set back may do.
        ['-30 seconds', true, false],
        ['11 seconds', false, false],
        ['14 minutes', false, false],
      ] as const) {
        const said = `${idle}, ${String(activity)}`;
        const one = await session(client, { idle });
        const before = await standing(client, one);
        assert.deepEqual(await resolve(login, one.token, activity), [rowOf(one)], said);
        const now = await standing(client, one);
        assert.equal(now?.state, 'active', said);
        assert.equal(now.xmin !== before?.xmin, isWritten, said);
        if (isWritten) assert.ok(now.since >= 0 && now.since < 5, `${said}: ${String(now.since)}`);
        assert.deepEqual(await eventsOf(client, one), [], said);
      }
      // One session is written, and no other of the person or of the firm.
      const beside = await Promise.all([
        session(client, { idle: '5 minutes' }),
        session(client, { idle: '5 minutes', account: colleague }),
      ]);
      const one = await session(client, { idle: '5 minutes' });
      const before = await Promise.all(beside.map((other) => standing(client, other)));
      await resolve(login, one.token, true);
      for (const [at, other] of beside.entries()) {
        assert.equal((await standing(client, other))?.xmin, before[at]?.xmin);
      }
    });
  });
});

test('session_resolve: a session of exactly 10 seconds is not written, for only an older one is [ADR-004, LD-216]', () => {
  // No clock can be stood still: the words say it.
  const source = server.sql(
    database,
    `SELECT prosrc FROM pg_proc WHERE oid = 'platform.session_resolve(text,text,boolean)'::regprocedure`,
  );
  assert.equal([...source.matchAll(/last_activity_at < .*interval '10 seconds'/g)].length, 2);
});

test('session_resolve: at its limit a session ends with the cause and one event of nobody, whatever the firm’s minutes [FR-P1-021, SR-P1-013, ADR-004, LD-216]', async (t) => {
  t.after(() => asSuperuser((client) => limited(client, firmA, 15)));
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      for (const minutes of [5, 15, 30]) {
        await limited(client, firmA, minutes);
        const cases: [idle: string, old: string, cause: string | null][] = [
          [`${String(minutes)} minutes -5 seconds`, '1 hour', null],
          [`${String(minutes)} minutes`, '1 hour', 'idle_limit'],
          ['1 second', '12 hours -5 seconds', null],
          ['1 second', '12 hours', 'absolute_limit'],
          // Both have passed: the one that came first.
          [`${String(minutes + 5)} minutes`, '12 hours 4 minutes', 'idle_limit'],
          [`${String(minutes + 1)} minutes`, '12 hours 2 minutes', 'absolute_limit'],
        ];
        for (const [idle, old, cause] of cases) {
          for (const activity of [true, false]) {
            const said = `${String(minutes)}: ${idle}, ${old}, ${String(activity)}`;
            const one = await session(client, { idle, old });
            const answer = await resolve(login, one.token, activity);
            const { state, cause: stated, endedInTime } = (await standing(client, one)) ?? {};
            if (cause === null) {
              assert.deepEqual([answer, state], [[rowOf(one)], 'active'], said);
              assert.deepEqual(await eventsOf(client, one), [], said);
            } else {
              assert.deepEqual([answer, state, stated], [[], 'ended', cause], said);
              assert.equal(endedInTime, true, said);
              assert.deepEqual(await eventsOf(client, one), [limitEvent(one, cause)], said);
            }
          }
        }
      }
      // In the session's own firm.
      const theirs = await session(client, { account: elsewhere, idle: '16 minutes' });
      assert.deepEqual(await resolve(login, theirs.token), []);
      assert.deepEqual(await eventsOf(client, theirs), [limitEvent(theirs, 'idle_limit', firmB)]);
    });
  });
});

test('session_resolve: a lower limit of the firm ends the session at the next resolve [FR-P1-021, LD-214, LD-216]', async (t) => {
  t.after(() => asSuperuser((client) => limited(client, firmA, 15)));
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const one = await session(client, { idle: '7 minutes' });
      assert.deepEqual(await resolve(login, one.token), [rowOf(one)]);
      await limited(client, firmA, 5);
      assert.deepEqual(await resolve(login, one.token, true), []);
      assert.equal((await standing(client, one))?.cause, 'idle_limit');
    });
  });
});

/** Everything that a resolve could have written, by the version of each row. */
const everything = async (client: Client): Promise<unknown> => {
  const { rows } = await client.query(
    `SELECT (SELECT md5(string_agg(s.id::text || s.xmin::text, ',' ORDER BY s.id)) FROM identity.session s) AS sessions,
            (SELECT count(*) FROM audit.event) AS events, (SELECT count(*) FROM audit.identity_record) AS subjects`,
  );
  return rows;
};

test('session_resolve: a session that has ended is no row, and nothing more is written [ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const one = await session(client, { idle: '16 minutes' });
      assert.deepEqual(await resolve(login, one.token, true), []);
      const signedOut = await session(client, { ended: true });
      const before = await everything(client);
      for (const { token } of [one, signedOut]) {
        for (const activity of [true, false]) {
          assert.deepEqual(await resolve(login, token, activity), []);
        }
      }
      assert.deepEqual(await everything(client), before);
      assert.equal((await eventsOf(client, one)).length, 1);
    });
  });
});

test('session_resolve: what the opener opens nothing for is no row, and nothing is written of it [SR-P1-002, ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const live = await session(client, { idle: '1 minute' });
      const refused: [
        said: string,
        token: string | null,
        activity?: boolean | null,
        host?: string | null,
      ][] = [
        ['unknown', newToken()],
        ['no token', null],
        ['empty', ''],
        ['short', live.token.slice(1)],
        ['long', `${live.token}A`],
        ['with a line break', `${live.token}\n`],
        ['with another sign', `${live.token.slice(1)}+`],
        ['no word of activity', live.token, null],
        ['the portal', live.token, true, 'portal'],
        ['the operator', live.token, true, 'operator'],
        ['another word', live.token, true, 'STAFF'],
        ['no host', live.token, true, null],
      ];
      // Live in every other way, and past a limit in every other way: neither is written of.
      for (const idle of ['1 minute', '16 minutes']) {
        for (const [said, account] of [
          ['a user of a client', client1],
          ['a restoration', restored],
          ['a stopped account', stopped],
          ['a closed firm', ofClosed],
        ] as const) {
          refused.push([`${said}, ${idle}`, (await session(client, { account, idle })).token]);
        }
        const twin = await session(client, { idle });
        await session(client, { account: elsewhere, token: twin.token, ended: true });
        refused.push([`a twin, ${idle}`, twin.token]);
      }
      // A row whose token has not the form of one: the opener opens it for nobody either.
      const ofAnotherForm = await session(client, { token: randomBytes(31).toString('base64url') });
      refused.push(['of another form', ofAnotherForm.token]);
      refused.push(['of a time to come', (await session(client, { idle: '-70 seconds' })).token]);
      const before = await everything(client);
      for (const [said, token, activity, host] of refused) {
        for (const each of activity === undefined ? [true, false] : [activity]) {
          assert.deepEqual(
            await resolve(login, token, each, host === undefined ? 'staff' : host),
            [],
            said,
          );
        }
      }
      assert.deepEqual(await everything(client), before);
      // The opener says the same of each that is a token.
      await asPeople(async (people) => {
        for (const [said, token, activity] of refused) {
          if (activity !== undefined) continue;
          const opened = await inTransaction(people, () =>
            people.query('SELECT FROM platform.scope_begin($1)', [token]),
          );
          assert.equal(opened.rowCount, 0, said);
        }
      });
    });
  });
});

test('session_resolve: a thousand failed ones write no row, take no lock and give no transaction its identifier [SR-P1-002, ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const written = async (): Promise<unknown> => {
        const { rows } = await client.query(
          `SELECT pg_current_wal_insert_lsn()::text AS wal, pg_snapshot_xmax(pg_current_snapshot())::text AS next`,
        );
        return rows;
      };
      const dead = await session(client, { ended: true });
      await resolve(login, newToken(), true);
      // The server writes a word of its own at times: it is quiet within a few tries.
      let isQuiet = false;
      for (let tries = 0; tries < 5 && !isQuiet; tries += 1) {
        await client.query('CHECKPOINT');
        const before = await written();
        for (let at = 0; at < 1000; at += 1) {
          await resolve(login, at % 2 === 0 ? newToken() : dead.token, true);
        }
        isQuiet = JSON.stringify(await written()) === JSON.stringify(before);
      }
      assert.ok(isQuiet, 'something was written each time');
      await inTransaction(login, async () => {
        await resolve(login, newToken(), true);
        const { rows } = await client.query<{ relation: string }>(
          `SELECT DISTINCT mode AS relation FROM pg_locks l JOIN pg_stat_activity a USING (pid)
            WHERE a.usename = 'rcm_resolve' AND l.locktype IN ('relation', 'transactionid', 'tuple')`,
        );
        assert.deepEqual(
          rows.map(({ relation }) => relation),
          ['AccessShareLock'],
        );
      });
    });
  });
});

const rounds = 20;
/** Both at once, each on a connection of its own; which begins first changes with the round. */
const race = async <A, B>(round: number, one: () => Promise<A>, two: () => Promise<B>) => {
  if (round % 2 === 0) return Promise.all([one(), two()]);
  const second = two();
  return Promise.all([one(), second]);
};
/** The end of a session by a person, with its event, as its operation does it. */
async function endedBy(
  people: Client,
  token: string,
  call: string,
  value: string,
): Promise<string> {
  await people.query('BEGIN');
  const { rows: opened } = await people.query<{ session_id: string }>(
    'SELECT session_id FROM platform.scope_begin($1)',
    [token],
  );
  const { rows } = await people.query<{ said: unknown }>(`SELECT ${call} AS said`, [value]);
  const said = String(rows[0]?.said);
  if (said === 'ended' || said === '1') {
    await people.query(
      `SELECT platform.audit_append('setting.change', 'done', record_type => 'session', record => $1, session => $2)`,
      [call.includes('session_end(') ? value : opened[0]?.session_id, opened[0]?.session_id],
    );
  }
  await people.query('COMMIT');
  return said;
}

test('session_resolve: two of one session at its limit are one end and one event [SR-P1-013, ADR-055, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver((one) =>
      asResolver(async (two) => {
        for (let round = 0; round < rounds; round += 1) {
          const expired = await session(client, { idle: '16 minutes' });
          assert.deepEqual(
            await race(
              round,
              () => resolve(one, expired.token, true),
              () => resolve(two, expired.token),
            ),
            [[], []],
          );
          assert.deepEqual(await eventsOf(client, expired), [limitEvent(expired, 'idle_limit')]);
        }
      }),
    );
  });
});

test('session_resolve: at the limit it meets an end by a person or by an administrator, and one of them ends it [FR-P1-151, ADR-055, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver((login) =>
      asPeople(async (people) => {
        for (const [call, isOne] of [
          ['platform.session_end($1)', true],
          ['platform.sessions_end_of($1)', false],
        ] as const) {
          // Whatever an earlier test left would be ended and counted too.
          await client.query('DELETE FROM identity.session');
          const by = await session(client);
          for (let round = 0; round < rounds; round += 1) {
            const expired = await session(client, {
              idle: '16 minutes',
              account: isOne ? me : colleague,
            });
            const [answer, said] = await race(
              round,
              () => resolve(login, expired.token),
              () => endedBy(people, by.token, call, isOne ? expired.id : colleague),
            );
            assert.deepEqual(answer, []);
            const now = await standing(client, expired);
            assert.deepEqual([now?.state, now?.endedInTime], ['ended', true]);
            const events = (await eventsOf(client, expired)).map(
              (event) => (event.said as { action: string }).action,
            );
            if (isOne) {
              // The person is told that a limit had ended it, whoever wrote so.
              assert.deepEqual([said, now?.cause], ['already', 'idle_limit']);
              assert.ok(events.length <= 1, events.join());
            } else if (said === '1') {
              assert.deepEqual([now?.cause, events], ['ended_by_administrator', []]);
            } else {
              assert.deepEqual([now?.cause, events], ['idle_limit', ['session.ended_at_limit']]);
            }
          }
        }
      }),
    );
  });
});

test('session_resolve: an activity that meets an end leaves an ended session, whose end is not before it [ADR-055, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver((login) =>
      asPeople(async (people) => {
        for (let round = 0; round < rounds; round += 1) {
          const [by, live] = [await session(client), await session(client, { idle: '1 minute' })];
          const [, said] = await race(
            round,
            () => resolve(login, live.token, true),
            () => endedBy(people, by.token, 'platform.session_end($1)', live.id),
          );
          assert.equal(said, 'ended');
          const now = await standing(client, live);
          assert.deepEqual(
            [now?.state, now?.cause, now?.endedInTime],
            ['ended', 'ended_by_self', true],
          );
        }
      }),
    );
  });
});

/** A resolve that counts as activity and waits for the row that `holder` has, until `ends`. */
async function whileHeld(
  client: Client,
  holder: Client,
  live: Session,
  holds: () => Promise<unknown>,
  passes: () => Promise<unknown> = () => Promise.resolve(),
): Promise<Record<string, unknown>[]> {
  return asResolver(async (login) => {
    // Longer than the login waits by itself, so that the end of the wait is the test's.
    await login.query("SET lock_timeout = '20s'");
    await holder.query('BEGIN');
    await holds();
    const answer = resolve(login, live.token, true);
    const isWaiting = async (): Promise<boolean> => {
      const { rows } = await client.query(
        `SELECT FROM pg_stat_activity WHERE usename = 'rcm_resolve' AND wait_event_type = 'Lock'`,
      );
      return rows.length > 0;
    };
    while (!(await isWaiting())) await new Promise((next) => setTimeout(next, 10));
    await passes();
    await holder.query('COMMIT');
    return answer;
  });
}

test('session_resolve: an activity that waited for the end of its session is no row [ADR-055, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asPeople(async (people) => {
      for (const [call, isOne] of [
        ['platform.session_end($1)', true],
        ['platform.sessions_end_of($1)', false],
      ] as const) {
        await client.query('DELETE FROM identity.session');
        const account = isOne ? me : colleague;
        const by = await session(client);
        const live = await session(client, { idle: '1 minute', account });
        const answer = await whileHeld(client, people, live, async () => {
          await people.query('SELECT FROM platform.scope_begin($1)', [by.token]);
          await people.query(`SELECT ${call}`, [isOne ? live.id : account]);
        });
        assert.deepEqual(answer, [], call);
        const now = await standing(client, live);
        assert.deepEqual([now?.state, now?.endedInTime], ['ended', true], call);
      }
      // One that waited for another activity is live, and is not written a second time.
      const used = await session(client, { idle: '1 minute' });
      const move = `UPDATE identity.session SET last_activity_at = clock_timestamp() WHERE id = '${used.id}'
                    RETURNING last_activity_at::text AS at`;
      let moved: unknown;
      await asSuperuser(async (holder) => {
        const answer = await whileHeld(client, holder, used, async () => {
          moved = (await holder.query<{ at: string }>(move)).rows[0]?.at;
        });
        assert.deepEqual(answer, [rowOf(used)]);
      });
      const { rows } = await client.query<{ at: string }>(
        'SELECT last_activity_at::text AS at FROM identity.session WHERE id = $1',
        [used.id],
      );
      assert.equal(rows[0]?.at, moved);
    });
  });
});

test('session_resolve: a session that passed its limit while it was waited for is not revived [FR-P1-021, ADR-055, LD-216]', async () => {
  await asSuperuser(async (client) => {
    for (const [idle, old, cause] of [
      ['16 minutes', '1 hour', 'idle_limit'],
      ['1 minute', '12 hours 1 minute', 'absolute_limit'],
    ] as const) {
      const live = await session(client, { idle: '1 minute' });
      await asSuperuser(async (holder) => {
        // As if the wait had lasted that long: a test that waits for a limit would be one of time.
        const answer = await whileHeld(client, holder, live, () =>
          holder.query(
            `UPDATE identity.session SET last_activity_at = clock_timestamp() - $2::interval,
                    started_at = clock_timestamp() - $3::interval WHERE id = $1`,
            [live.id, idle, old],
          ),
        );
        assert.deepEqual(answer, [], cause);
      });
      const now = await standing(client, live);
      assert.equal(now?.state, 'active');
      assert.ok(now.since > 50, String(now.since));
      // The next one ends it, as any that is past its limit.
      await asResolver((login) => resolve(login, live.token, true));
      assert.equal((await standing(client, live))?.cause, cause);
    }
    // And one whose limit comes in the wait itself: it had not when the resolve began.
    const live = await session(client, { idle: '1 minute' });
    await asSuperuser(async (holder) => {
      const answer = await whileHeld(
        client,
        holder,
        live,
        () =>
          holder.query(
            `UPDATE identity.session SET last_activity_at = clock_timestamp() - interval '14 minutes 57 seconds' WHERE id = $1`,
            [live.id],
          ),
        () => holder.query('SELECT pg_sleep(3.2)'),
      );
      assert.deepEqual(answer, []);
    });
    const now = await standing(client, live);
    assert.ok(now?.state === 'active' && now.since > 890, String(now?.since));
  });
});

test('session ends: none is before the last activity, whoever ends the session [ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asPeople(async (people) => {
      for (const [call, isOne] of [
        ['platform.session_end($1)', true],
        ['platform.sessions_end_of($1)', false],
      ] as const) {
        const by = await session(client);
        // Written while the transaction that ends it had begun, or by a clock that was ahead.
        const ahead = await session(client, {
          idle: '-30 seconds',
          account: isOne ? me : colleague,
        });
        assert.ok(
          ['ended', '1'].includes(
            await endedBy(people, by.token, call, isOne ? ahead.id : colleague),
          ),
        );
        const { rows } = await client.query(
          'SELECT state, ended_at = last_activity_at AS "atItsLast" FROM identity.session WHERE id = $1',
          [ahead.id],
        );
        assert.deepEqual(rows, [{ state: 'ended', atItsLast: true }]);
      }
      // The absolute limit with an activity ahead of now.
      const old = await session(client, { idle: '-30 seconds', old: '12 hours 1 minute' });
      await asResolver((login) => resolve(login, old.token));
      const now = await standing(client, old);
      assert.deepEqual([now?.cause, now?.endedInTime], ['absolute_limit', true]);
    });
  });
});

/** As if so many minutes had passed since everything of the session. */
const later = (client: Client, { id }: Session, minutes: number): Promise<unknown> =>
  client.query(
    `UPDATE identity.session SET started_at = started_at - make_interval(mins => $2),
            last_activity_at = last_activity_at - make_interval(mins => $2) WHERE id = $1`,
    [id, minutes],
  );

test('session_resolve: polling does not keep a session, and activity keeps it until 12 hours [FR-P1-021, ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const polled = await session(client, { old: '0 seconds' });
      const minutesOf = async (one: Session, activity: boolean): Promise<number> => {
        for (let minute = 1; ; minute += 1) {
          await later(client, one, 1);
          if ((await resolve(login, one.token, activity)).length === 0) return minute;
          assert.ok(minute < 1000, 'it never ends');
        }
      };
      assert.equal(await minutesOf(polled, false), 15);
      assert.equal((await standing(client, polled))?.cause, 'idle_limit');
      const used = await session(client, { old: '0 seconds' });
      assert.equal(await minutesOf(used, true), 12 * 60);
      assert.equal((await standing(client, used))?.cause, 'absolute_limit');
    });
  });
});

test('session_resolve: only the write of an activity is committed without waiting for the disk [ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const settingAfter = async (one: Session, activity: boolean): Promise<unknown> =>
        inTransaction(login, async () => {
          await resolve(login, one.token, activity);
          const { rows } = await login.query<object>('SHOW synchronous_commit');
          return rows;
        });
      const live = await session(client, { idle: '1 minute' });
      const expired = await session(client, { idle: '16 minutes' });
      // As the deployed server has it: that of the tests waits for no disk at all.
      await login.query('SET synchronous_commit = on');
      assert.deepEqual(await settingAfter(live, true), [{ synchronous_commit: 'off' }]);
      assert.deepEqual(await settingAfter(live, false), [{ synchronous_commit: 'on' }]);
      assert.deepEqual(await settingAfter(expired, true), [{ synchronous_commit: 'on' }]);
      // And of that transaction alone.
      await resolve(login, live.token, true);
      assert.deepEqual((await login.query('SHOW synchronous_commit')).rows, [
        { synchronous_commit: 'on' },
      ]);
    });
  });
});

test('session_resolve: the scope that it writes is over with its statement [SR-P2-007, ADR-002, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      for (const idle of ['1 minute', '16 minutes']) {
        await resolve(login, (await session(client, { idle })).token, true);
        for (const setting of carrierNames) {
          const { rows } = await login.query<{ held: string | null }>(
            'SELECT current_setting($1, true) AS held',
            [setting],
          );
          assert.ok((rows[0]?.held ?? '') === '', `${idle}: ${setting}`);
        }
      }
    });
  });
});

test('session_resolve: after a write in its transaction it writes nothing, and no half of an end [ADR-002, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const expired = await session(client, { idle: '16 minutes' });
      const live = await session(client, { idle: '1 minute' });
      const before = await everything(client);
      for (const { token } of [expired, live]) {
        await inTransaction(login, async () => {
          await login.query('SELECT pg_current_xact_id()');
          assert.equal(await attempt(login, resolving(token, true)), '25001');
        });
      }
      assert.deepEqual(await everything(client), before);
      // Alone in a transaction that was begun it is as it is without one.
      await login.query('BEGIN');
      assert.deepEqual(await resolve(login, expired.token), []);
      await login.query('COMMIT');
      assert.equal((await standing(client, expired))?.cause, 'idle_limit');
    });
  });
});

test('session_resolve: where nothing can be written it fails, and ends no session [ADR-004, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await asResolver(async (login) => {
      const expired = await session(client, { idle: '16 minutes' });
      const live = await session(client, { idle: '1 minute' });
      await login.query('SET default_transaction_read_only = on');
      for (const { token } of [expired, live]) {
        assert.equal(await codeOf(resolve(login, token, true)), '25006');
      }
      await login.query('SET default_transaction_read_only = off');
      assert.equal((await standing(client, expired))?.state, 'active');

      // The row is another's for longer than the login waits.
      await client.query('BEGIN');
      await client.query('SELECT FROM identity.session WHERE id = ANY ($1) FOR UPDATE', [
        [expired.id, live.id],
      ]);
      for (const { token } of [expired, live]) {
        assert.equal(await codeOf(resolve(login, token, true)), '55P03');
      }
      await client.query('ROLLBACK');
      assert.equal((await standing(client, expired))?.state, 'active');
      assert.deepEqual(await eventsOf(client, expired), []);
      assert.deepEqual(await resolve(login, expired.token), []);
      assert.equal((await eventsOf(client, expired)).length, 1);
    });
  });
});

test('session rights: the resolver runs its one function and reaches nothing else, and no other login runs it [SR-P2-020, ADR-003, LD-216]', async () => {
  const path = 'search_path=pg_catalog, pg_temp';
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner) || ' ' || p.prosecdef
                || ' ' || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') || ' '
                || (SELECT string_agg(a.grantee::regrole::text, ',') FROM aclexplode(p.proacl) a
                     WHERE a.grantee <> p.proowner), E'\\n' ORDER BY p.oid::regprocedure::text)
         FROM pg_proc p WHERE proname IN ('session_resolve', 'session_end_at_limit')`,
    ),
    [
      `platform.session_end_at_limit(uuid) rcm_owner_session true v ${path} rcm_owner_scope`,
      `platform.session_resolve(text,text,boolean) rcm_owner_scope true v ${path} rcm_resolve`,
    ].join('\n'),
  );
  await asSuperuser(async (client) => {
    const live = await session(client, { idle: '16 minutes' });
    const ending = `SELECT platform.session_end_at_limit('${live.id}')`;
    for (const { name } of logins) {
      await connected(server.url(database, name), (login) =>
        inTransaction(login, async () => {
          assert.equal(await attempt(login, ending), notPermitted, name);
          if (name === 'rcm_resolve') return;
          assert.equal(await attempt(login, resolving(live.token, true)), notPermitted, name);
        }),
      );
    }
    assert.equal((await standing(client, live))?.state, 'active');
    await asResolver(async (login) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`,
      );
      assert.ok(rows.length > 30, String(rows.length));
      const mine = await session(client, { idle: '1 minute' });
      await inTransaction(login, async () => {
        // Under the scope that a resolve leaves in its transaction as well.
        assert.equal((await resolve(login, mine.token, true)).length, 1);
        for (const { name } of rows) {
          assert.equal(await attempt(login, `SELECT FROM ${name}`), notPermitted, name);
        }
        for (const statement of [
          'SELECT platform.scope_firm()',
          'SELECT platform.scope_session()',
          `SELECT platform.scope_begin('${mine.token}')`,
          'SELECT platform.sessions_of_self()',
          `SELECT platform.audit_append('session.ended_at_limit', 'done')`,
          `UPDATE identity.session SET last_activity_at = now()`,
        ]) {
          assert.equal(await attempt(login, statement), notPermitted, statement);
        }
      });
    });
  });
});

test('session rights: under the scope of a resolve its owner writes the activity of a session of the firm, and nothing else [FR-P2-001, ADR-002, LD-216]', async () => {
  await asSuperuser(async (client) => {
    await client.query('DELETE FROM identity.session');
    const [mine, theirs] = [
      await session(client, { idle: '1 minute' }),
      await session(client, { idle: '1 minute', account: elsewhere }),
    ];
    // What the function leaves in its transaction, seen by a reader that a test alone has.
    for (const [idle, purpose] of [
      ['1 minute', 'session.activity'],
      ['16 minutes', 'session.limit'],
    ] as const) {
      const one = await session(client, { idle });
      await inTransaction(client, async () => {
        await client.query(resolving(one.token, true));
        const { rows } = await client.query<Record<string, unknown>>(
          `SELECT platform.scope_firm() AS firm, platform.scope_account() AS account,
                  platform.scope_kind() AS kind, platform.scope_origin() AS origin,
                  platform.scope_all() AS "all", platform.scope_practices() AS practices,
                  current_setting('rcm.scope_permissions') AS permissions,
                  platform.scope_session() AS session, platform.scope_purpose() AS purpose`,
        );
        assert.deepEqual(rows, [
          {
            ...{ firm: firmA, account: null, kind: 'staff', origin: 'platform', all: false },
            ...{ practices: [], permissions: '', session: one.id, purpose },
          },
        ]);
      });
      await client.query('DELETE FROM identity.session WHERE id = $1', [one.id]);
    }
    const under = opens({
      firm: firmA,
      origin: 'platform',
      session: mine.id,
      purpose: 'session.activity',
    });
    const moves = 'UPDATE identity.session SET last_activity_at = now()';
    for (const [scope, reached] of [
      [under, [mine.id]],
      // Without a scope it moves none.
      [null, []],
    ] as const) {
      await inTransaction(client, async () => {
        if (scope !== null) await client.query(scope);
        await client.query('SET LOCAL ROLE rcm_owner_scope');
        const { rows } = await client.query<{ id: string }>(`${moves} RETURNING id`);
        assert.deepEqual(
          rows.map(({ id }) => id),
          reached,
        );
        assert.equal(await attempt(client, `${moves} WHERE id = '${theirs.id}'`), 0);
        for (const statement of [
          `UPDATE identity.session SET state = 'ended', ended_at = now(), end_cause = 'idle_limit'`,
          `UPDATE identity.session SET started_at = now()`,
          `UPDATE identity.session SET account_id = '${colleague}'`,
          'DELETE FROM identity.session',
          `UPDATE identity.account SET state = 'active'`,
          'UPDATE identity.firm SET idle_limit_minutes = 30',
          `INSERT INTO audit.event (id, firm_id, occurred_at, on_behalf, action, outcome, part_count)
           VALUES (uuidv7(), '${firmA}', now(), 'none', 'setting.change', 'done', 0)`,
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      });
    }
    const { rows } = await client.query<{ held: string }>(
      `SELECT string_agg(DISTINCT privilege_type || ' ' || table_schema || '.' || table_name || '.' || column_name, ',') AS held
         FROM information_schema.column_privileges
        WHERE grantee = 'rcm_owner_scope' AND privilege_type <> 'SELECT'
          AND NOT (table_schema = 'platform' AND table_name = 'scope_key')`,
    );
    assert.equal(rows[0]?.held, 'UPDATE identity.session.last_activity_at');
  });
});

test('session_end_at_limit: it looks again under its lock, and ends no live session, no ended one and none of another firm [SR-P1-013, FR-P2-001, LD-216]', async () => {
  await asSuperuser(async (client) => {
    const [live, over, theirs, done] = [
      await session(client, { idle: '1 minute' }),
      await session(client, { idle: '16 minutes' }),
      await session(client, { idle: '16 minutes', account: elsewhere }),
      await session(client, { idle: '16 minutes', ended: true }),
    ];
    const called = async (which: Session | null, scoped = true): Promise<unknown> => {
      await client.query('BEGIN');
      if (scoped) await client.query(opens({ firm: firmA, origin: 'platform' }));
      const { rows } = await client.query<{ said: unknown }>(
        'SELECT platform.session_end_at_limit($1) AS said',
        [which?.id ?? null],
      );
      await client.query('COMMIT');
      return rows[0]?.said;
    };
    const before = await everything(client);
    for (const one of [live, theirs, done, null]) assert.equal(await called(one), null);
    assert.equal(await called(over, false), null);
    // Without the wall of the table as well: the function itself keeps to the firm of the scope.
    const { rows: stood } = await client.query<{ wall: string; qual: string }>(
      `SELECT format('ALTER POLICY %I ON identity.%I USING ', policyname, tablename) AS wall, qual
         FROM pg_policies WHERE (tablename, policyname) IN
              (('session', 'rcm_owner_session_update'), ('firm', 'rcm_owner_session_select'))`,
    );
    assert.equal(stood.length, 2);
    try {
      for (const { wall } of stood) await client.query(`${wall}(true)`);
      assert.equal(await called(theirs), null);
    } finally {
      for (const { wall, qual } of stood) await client.query(`${wall}(${qual})`);
    }
    assert.deepEqual(await everything(client), before);
    assert.equal(await called(over), 'idle_limit');
    assert.deepEqual((await standing(client, over))?.cause, 'idle_limit');
  });
});

test('session_resolve: its action is there as soon as the function is [ADR-005, LD-216]', () => {
  assert.equal(
    server.sql(
      database,
      `SELECT class, detail_keys, retired FROM audit.action WHERE code = 'session.ended_at_limit'`,
    ),
    'other|{cause}|f',
  );
});
