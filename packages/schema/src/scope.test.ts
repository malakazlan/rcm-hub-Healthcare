import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences, functionBodies } from './check-catalogue.ts';
import { functionId, functions, type DeclaredFunction } from './functions.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { firmsSql, samples, sampleSql } from './test-support/samples.ts';
import {
  carried,
  carrierNames,
  carrierSettings,
  headOf,
  isOfAPerson,
  keyOf,
  kinds,
  migrationsSql,
  openerDeclared,
  openerSql,
  opens,
  origins,
  type Carrier,
  type HeadParts,
} from './test-support/scope.ts';

const run = promisify(execFile);
/** Migrations and code, without the tests and without what is generated. */
const whereCodeStands = [
  ...['apps', 'packages', 'workers', 'tools', ':!*.test.ts'],
  ...[':!packages/schema/schema.sql', ':!packages/schema/function-bodies.json'],
];
const server = startServer();
after(() => {
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const first = uuid('10');
const second = uuid('20');
const third = uuid('30');
const me = uuid('c1');
/** An invented session of that person. */
const mine = uuid('e1');
const runtime = ['rcm_application', 'rcm_emergency'];
const notPermitted = '42501';
const alreadyUnderWay = '25001';
const badArgument = '22023';
const noKey = '55000';

/**
 * Bootstrap, every migration, a key, the opener of the tests and the sample tables, with
 * one row of each of three practices: two of firm A and one of firm B.
 */
function database(): string {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  server.sql(name, migrationsSql);
  server.sql(name, openerSql);
  server.sql(name, sampleSql);
  server.sql(name, firmsSql(firmA, firmB));
  server.sql(
    name,
    `INSERT INTO sample.claim_event (firm_id, practice_id, note) VALUES
       ('${firmA}', '${first}', 'kept'), ('${firmA}', '${second}', 'kept'), ('${firmB}', '${third}', 'kept')`,
  );
  return name;
}

/** For the tests that change nothing but their own transaction. */
let shared: string;
before(() => {
  shared = database();
});

async function as<T>(role: string, name: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: server.url(name, role) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** One transaction, rolled back: nothing a test does in it stays. */
async function inTransaction<T>(client: Client, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    return await work();
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Inside a transaction: the code of the refusal, or the number of rows. The transaction goes on. */
async function attempt(
  client: Client,
  statement: string | { text: string; values: unknown[] },
): Promise<string | number> {
  await client.query('SAVEPOINT attempt');
  try {
    const result = await client.query(statement);
    await client.query('RELEASE attempt');
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK TO attempt');
    return (error as DatabaseError).code ?? 'no code';
  }
}

const readers = {
  firm: 'platform.scope_firm()::text',
  account: 'platform.scope_account()::text',
  all: 'platform.scope_all()',
  practices: 'platform.scope_practices()::text[]',
  has: `platform.scope_has('settings.manage')`,
  reaches: `platform.scope_reaches('settings.manage', NULL)`,
  kind: 'platform.scope_kind()',
  origin: 'platform.scope_origin()',
  purpose: 'platform.scope_purpose()',
  session: 'platform.scope_session()::text',
};
type Read = Record<keyof typeof readers, unknown>;
const nothing: Read = {
  firm: null,
  account: null,
  all: null,
  practices: null,
  has: null,
  reaches: null,
  kind: null,
  origin: null,
  purpose: null,
  session: null,
};
const everyReader = `SELECT ${Object.entries(readers)
  .map(([name, reader]) => `${reader} AS "${name}"`)
  .join(', ')}`;

const read = async (client: Client): Promise<Read> =>
  (await client.query<Read>(everyReader)).rows[0] ?? nothing;

/** The practices whose rows the policies let through. */
const seen = async (client: Client): Promise<string[]> =>
  (
    await client.query<{ practice: string }>(
      'SELECT practice_id::text AS practice FROM sample.claim_event ORDER BY 1',
    )
  ).rows.map(({ practice }) => practice);

/** A carrier without a scope. */
const cleared: Carrier = { head: '', practices: '', permissions: '', ofFirm: '', ofAssigned: '' };

const fields = Object.entries(carrierSettings) as [keyof Carrier, string][];
const carrier = async (client: Client): Promise<Carrier> => {
  const { rows } = await client.query<Carrier>(
    `SELECT ${fields.map(([field, name]) => `current_setting('${name}', true) AS "${field}"`).join(', ')}`,
  );
  assert.ok(rows[0]);
  return rows[0];
};

const put = async (client: Client, held: Carrier): Promise<void> => {
  await client.query(
    `SELECT ${fields.map(([, name], at) => `set_config('${name}', $${String(at + 1)}, true)`).join(', ')}`,
    fields.map(([field]) => held[field]),
  );
};

/** This backend and this transaction, which from here on has its identifier. */
async function here(client: Client): Promise<Pick<HeadParts, 'process' | 'start' | 'identifier'>> {
  const { rows } = await client.query<{ process: number; start: string; identifier: string }>(
    `SELECT pg_backend_pid() AS process, encode(timestamptz_send(now()), 'hex') AS start,
            pg_current_xact_id()::text AS identifier`,
  );
  assert.ok(rows[0]);
  return { ...rows[0], identifier: BigInt(rows[0].identifier) };
}

/** The keys of a database as the pads that stand in their rows, oldest first. */
const pads = (name: string): string[] =>
  server
    .sql(
      name,
      `SELECT coalesce(string_agg(encode(inner_pad, 'hex'), ',' ORDER BY made_at, id), '') FROM platform.scope_key`,
    )
    .split(',')
    .filter((pad) => pad !== '');
const presentKey = (name: string): Buffer => keyOf(pads(name).at(-1) ?? '');

/** A head of firm A with every practice, right in every field for this transaction. */
const rightParts = (where: Pick<HeadParts, 'process' | 'start' | 'identifier'>): HeadParts => ({
  label: 'scope',
  version: 3,
  firm: firmA,
  account: null,
  kind: 1,
  origin: 1,
  all: true,
  ...where,
  practices: '',
  permissions: '',
  ofFirm: '',
  ofAssigned: '',
  session: mine,
  purpose: '',
});
const signed = (parts: HeadParts, key: Buffer): Carrier => ({
  head: carried(headOf(parts), key),
  practices: parts.practices,
  permissions: parts.permissions,
  ofFirm: parts.ofFirm,
  ofAssigned: parts.ofAssigned,
});

test('scope: the signature of a head equals HMAC-SHA-256 computed outside the database [ADR-002]', async () => {
  const [pad = ''] = pads(shared);
  const key = keyOf(pad);
  assert.equal(key.length, 64);
  assert.equal(
    server.sql(shared, `SELECT encode(outer_pad, 'hex') FROM platform.scope_key`),
    Buffer.from(key.map((byte) => byte ^ 0x5c)).toString('hex'),
    'the two pads are one key under the two constants of the standard',
  );

  await as('rcm_application', shared, async (client) => {
    await inTransaction(client, async () => {
      await client.query(
        opens({
          firm: firmA,
          account: me,
          kind: 'job',
          origin: 'agent',
          practices: [second, first, second],
          permissions: ['settings.manage', 'reports.read', 'settings.manage', 'notes.read'],
          marks: ['assigned', 'assigned', 'firm', 'own'],
          purpose: 'eligibility_check',
        }),
      );
      const held = await carrier(client);
      assert.equal(held.practices, `${first},${second}`, 'sorted, each once');
      assert.equal(held.permissions, 'notes.read,reports.read,settings.manage');
      assert.equal(held.ofFirm, 'settings.manage');
      assert.equal(
        held.ofAssigned,
        'reports.read,settings.manage',
        'one with two marks is in both',
      );
      const head = headOf({
        label: 'scope',
        version: 3,
        firm: firmA,
        account: me,
        kind: 4,
        origin: 2,
        all: false,
        ...(await here(client)),
        practices: held.practices,
        permissions: held.permissions,
        ofFirm: held.ofFirm,
        ofAssigned: held.ofAssigned,
        session: null,
        purpose: 'eligibility_check',
      });
      assert.equal(held.head, carried(head, key), 'every byte of the head, and its signature');
      assert.deepEqual(await read(client), {
        firm: firmA,
        account: me,
        all: false,
        practices: [first, second],
        has: true,
        reaches: true,
        kind: 'job',
        origin: 'agent',
        purpose: 'eligibility_check',
        session: null,
      });
      // The policies of this role are for a scope of the staff.
      assert.deepEqual(await seen(client), []);
    });

    // Lists long enough that no plan gives them in order by chance.
    const many = Array.from({ length: 60 }, (_, index) => uuid(String(99 - index)));
    const codes = [
      ...Array.from({ length: 40 }, (_, index) => `area.right_${String(99 - index)}`),
      // A language's order and the order of bytes put these differently.
      'a_b.c',
      'a.b_c',
      'ab.c',
      'a1.c',
    ];
    await inTransaction(client, async () => {
      const marks = codes.map((_, index) => (index % 2 === 0 ? 'firm' : 'assigned'));
      await client.query(opens({ firm: firmA, practices: many, permissions: codes, marks }));
      const held = await carrier(client);
      assert.equal(held.practices, [...many].sort().join(','));
      assert.equal(held.permissions, [...codes].sort().join(','));
      const by = (rest: number): string =>
        codes
          .filter((_, index) => index % 2 === rest)
          .sort()
          .join(',');
      assert.equal(held.ofFirm, by(0));
      assert.equal(held.ofAssigned, by(1));
    });

    for (const [index, kind] of kinds.entries()) {
      const origin = origins[index % origins.length] ?? '';
      await inTransaction(client, async () => {
        const session = isOfAPerson(kind) ? mine : null;
        await client.query(opens({ firm: firmB, kind, origin, all: true, session }));
        assert.deepEqual(await read(client), {
          firm: firmB,
          account: null,
          all: true,
          practices: [],
          has: false,
          reaches: false,
          kind,
          origin,
          purpose: '',
          session,
        });
        assert.deepEqual(await seen(client), kind === 'staff' ? [third] : []);
      });
    }
  });

  // The role that only reads opens a scope too: its transaction is read-only.
  await as('rcm_emergency', shared, async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens({ firm: firmA, practices: [second] }));
      assert.equal((await read(client)).firm, firmA);
    });
  });
});

test('scope: each forged carrier reads as no scope [ADR-002]', async () => {
  const insert = `INSERT INTO sample.claim_event (firm_id, practice_id, note) VALUES ('${firmB}', '${third}', 'forged')`;
  for (const role of runtime) {
    await as(role, shared, async (client) => {
      // The role that only reads may ask to write: its rights and the policies refuse it.
      await client.query('SET default_transaction_read_only = off');
      const readsNothing = async (why: string): Promise<void> => {
        assert.deepEqual(await read(client), nothing, `${role}: ${why}`);
        assert.deepEqual(await seen(client), [], `${role}: ${why}`);
        assert.equal(await attempt(client, insert), notPermitted, `${role}: ${why}`);
      };

      await inTransaction(client, async () => {
        await readsNothing('no scope at all');
        const parts = { ...rightParts(await here(client)), firm: firmB };
        const head = headOf(parts);
        const byHand = (ending: Buffer): Carrier => ({
          ...cleared,
          head: Buffer.concat([head, ending]).toString('hex'),
        });
        await put(client, byHand(Buffer.alloc(32)));
        await readsNothing('a head made by hand with an empty signature');
        await put(client, byHand(createHash('sha256').update(head).digest()));
        await readsNothing('a head made by hand with a hash for a signature');
        await put(client, signed(parts, Buffer.alloc(64)));
        await readsNothing('a head signed with a key of zeroes');
        await put(client, {
          head: firmB,
          practices: third,
          permissions: 'settings.manage',
          ofFirm: 'settings.manage',
          ofAssigned: 'settings.manage',
        });
        await readsNothing('plain values under the names of the carrier');
        await put(client, cleared);
        await readsNothing('an empty carrier');
      });

      await inTransaction(client, async () => {
        await client.query(
          opens({
            firm: firmA,
            practices: [first],
            permissions: ['reports.read', 'notes.read'],
            marks: ['assigned', 'own'],
          }),
        );
        const held = await carrier(client);
        assert.deepEqual(await seen(client), [first]);

        const otherFirm = firmB.replaceAll('-', '');
        await put(client, {
          ...held,
          head: `${held.head.slice(0, 12)}${otherFirm}${held.head.slice(44)}`,
        });
        await readsNothing('another firm in the head, under the old signature');
        await put(client, { ...held, head: `${held.head.slice(0, 80)}01${held.head.slice(82)}` });
        await readsNothing('the mark of every practice set, under the old signature');
        const { head } = held;
        await put(client, {
          ...held,
          head: `${head.slice(0, 410)}${mine.replaceAll('-', '')}${head.slice(442)}`,
        });
        await readsNothing('another session in the head, under the old signature');
        await put(client, {
          ...held,
          head: `${head.slice(0, 410)}${'0'.repeat(32)}${head.slice(442)}`,
        });
        await readsNothing('the session taken out of the head, under the old signature');
        await put(client, { ...held, practices: `${held.practices},${second}` });
        await readsNothing('a longer list of practices under the old head');
        await put(client, { ...held, practices: second });
        await readsNothing('another list of the same length under the old head');
        await put(client, { ...held, permissions: `${held.permissions},settings.manage` });
        await readsNothing('a longer list of permissions under the old head');
        assert.deepEqual([held.ofFirm, held.ofAssigned], ['', 'reports.read']);
        await put(client, { ...held, ofFirm: 'reports.read' });
        await readsNothing('a permission of assigned practices added to those of the firm');
        await put(client, { ...held, ofFirm: held.ofAssigned, ofAssigned: held.ofFirm });
        await readsNothing('the lists of the two marks under each other’s name');
        await put(client, { ...held, ofAssigned: held.permissions });
        await readsNothing('a permission of oneself added to those of assigned practices');
        await put(client, { ...held, ofAssigned: '' });
        await readsNothing('the list of assigned practices emptied');
        await put(client, { ...held, practices: '', permissions: `${first},reports.read` });
        await readsNothing('a value moved from one list to the other');
        await put(client, { ...held, practices: held.permissions, permissions: held.practices });
        await readsNothing('the two lists under each other’s name');
        await put(client, { ...held, head: held.head.toUpperCase() });
        await readsNothing('the head in another writing');
        // What cannot be a head at all is no scope, and no error.
        await put(client, { ...held, head: `${held.head}0` });
        await readsNothing('a head of an odd number of digits');
        await put(client, { ...held, head: held.head.slice(0, 100) });
        await readsNothing('a head too short to hold its fields');
        await put(client, { ...held, head: held.head.slice(-64) });
        await readsNothing('a signature alone');

        // The control: with the carrier as it was written, the scope is read again.
        await put(client, held);
        assert.deepEqual(await seen(client), [first]);
      });

      // A head and its lists, replayed in the next transaction.
      await client.query('BEGIN');
      await client.query(opens({ firm: firmA, practices: [first], permissions: ['reports.read'] }));
      const old = await carrier(client);
      await client.query('COMMIT');
      assert.deepEqual(await carrier(client), cleared, 'the carrier ends with its transaction');
      await inTransaction(client, async () => {
        await here(client);
        await put(client, old);
        await readsNothing('the carrier of the transaction before');
      });
    });
  }
});

test('scope: a carrier swapped inside one statement reads no row of either scope [ADR-002]', async () => {
  await as('rcm_application', shared, async (client) => {
    // A whole carrier that was valid a moment ago, for the other firm.
    await client.query('BEGIN');
    await client.query(opens({ firm: firmB, all: true }));
    const old = await carrier(client);
    await client.query('COMMIT');

    const swaps: [string, string, string[]][] = [
      ['a longer list', carrierSettings.practices, [`${first},${second}`]],
      ['the head of the other firm', carrierSettings.head, [old.head]],
    ];
    for (const [what, setting, values] of swaps) {
      const swap = `set_config('${setting}', $1, true)`;
      const shapes = [
        `WITH swap AS MATERIALIZED (SELECT ${swap} AS put)
         SELECT w.practice_id::text AS practice FROM swap, sample.claim_event w`,
        `SELECT w.practice_id::text AS practice FROM sample.claim_event w
          WHERE (SELECT ${swap}) IS NOT NULL`,
        `SELECT w.practice_id::text AS practice FROM sample.claim_event w WHERE ${swap} IS NOT NULL
         UNION ALL SELECT v.practice_id::text FROM sample.claim_event v`,
        `SELECT v.practice_id::text AS practice
           FROM (SELECT ${swap} AS put FROM sample.claim_event LIMIT 1) s, sample.claim_event v`,
      ];
      for (const [index, shape] of shapes.entries()) {
        await inTransaction(client, async () => {
          await client.query(opens({ firm: firmA, practices: [first] }));
          const { rows } = await client.query<{ practice: string }>(shape, values);
          const outside = rows.filter(({ practice }) => practice !== first);
          assert.deepEqual(outside, [], `${what}, statement ${String(index)}`);
          // After the statement the carrier is not the signed one, and nothing is read.
          assert.deepEqual(await read(client), nothing, `${what}, statement ${String(index)}`);
          assert.deepEqual(await seen(client), []);
        });
      }
    }

    // The swap does happen between two readings of one statement: the first reads the
    // scope, the second nothing.
    await inTransaction(client, async () => {
      await client.query(opens({ firm: firmA, practices: [first] }));
      const { rows } = await client.query<{ before: number; after: number }>(
        `SELECT (SELECT count(*)::integer FROM sample.claim_event) AS before,
                set_config('${carrierSettings.practices}', $1, true) AS put,
                (SELECT count(*)::integer FROM sample.claim_event v) AS after`,
        [`${first},${second}`],
      );
      assert.deepEqual([rows[0]?.before, rows[0]?.after], [1, 0]);
    });
  });
});

test('scope: every reader answers null for a head whose signature is wrong [ADR-002]', async () => {
  await as('rcm_application', shared, async (client) => {
    await inTransaction(client, async () => {
      await client.query(
        opens({
          firm: firmA,
          account: me,
          practices: [first],
          session: mine,
          purpose: 'erasure',
        }),
      );
      const held = await carrier(client);
      // Each of the 32 bytes of the signature counts.
      const from = held.head.length - 64;
      for (let byte = 0; byte < 32; byte += 1) {
        const at = from + 2 * byte;
        const digit = held.head[at] === '0' ? '1' : '0';
        await put(client, {
          ...held,
          head: `${held.head.slice(0, at)}${digit}${held.head.slice(at + 1)}`,
        });
        assert.equal((await read(client)).firm, null, `byte ${String(byte)} of the signature`);
      }
      const lastDigit = held.head.endsWith('0') ? '1' : '0';
      const wrong = { ...held, head: `${held.head.slice(0, -1)}${lastDigit}` };
      for (const [name, reader] of Object.entries(readers)) {
        const one = async (): Promise<unknown> =>
          (await client.query<{ value: unknown }>(`SELECT ${reader} AS value`)).rows[0]?.value;
        await put(client, wrong);
        assert.equal(await one(), null, name);
        await put(client, held);
        assert.notEqual(await one(), null, `${name} answers under the right signature`);
      }
    });
  });

  // No reader has a way to an answer that does not pass the one verification. The readers
  // are the functions of the scope's owner: no other owner holds a right on what they read.
  const definitions = server.sql(
    shared,
    `SELECT string_agg(p.oid::regprocedure || ' ' || (pg_get_functiondef(p.oid) LIKE '%platform.scope_checked()%'), ',' ORDER BY p.oid::regprocedure::text)
       FROM pg_proc p
      WHERE p.pronamespace = 'platform'::regnamespace AND p.prosecdef
        AND pg_get_userbyid(p.proowner) = 'rcm_owner_scope'
        AND p.proname !~ '^scope_(key_renew|begin(_(platform_)?step)?|open_for_test)$'`,
  );
  assert.equal(
    definitions,
    [
      // This and holiday_day read shipped tables, which are the same for every firm, and ask no scope.
      'platform.answering_version(text,date,date) false',
      // Both ask scope_time_zone(), which goes by scope_kind() and scope_firm().
      'platform.firm_midnight(date) false',
      'platform.firm_today() false',
      'platform.holiday_day(text,date[],date) false',
      // It says of a hash whether it is that of an invitation, to the owner of those alone.
      'platform.invitation_token_known(bytea) false',
      'platform.scope_account() true',
      'platform.scope_all() true',
      'platform.scope_firm() true',
      'platform.scope_has(text) true',
      // It asks scope_kind(), and that one verifies.
      'platform.scope_is_of_staff() false',
      'platform.scope_kind() true',
      'platform.scope_origin() true',
      'platform.scope_practices() true',
      'platform.scope_purpose() true',
      'platform.scope_reaches(text,uuid) true',
      'platform.scope_session() true',
      // It reads no row and asks no scope: it compares the times that it is given.
      'platform.session_limit(timestamp with time zone,timestamp with time zone,smallint,timestamp with time zone) false',
      // It ends a sign-in, by the scope of its begin: see below.
      'platform.session_open(text,bigint,boolean,text,text,inet,text) false',
      // This one gives a row to a login that has no scope: it goes by the token, as the opener.
      'platform.session_resolve(text,text,boolean) false',
      // Those of a sign-in: a begin goes by the passkey, and what ends one asks scope_purpose().
      'platform.sign_in_begin(text,text,text) false',
      'platform.sign_in_failed(text,text,inet) false',
      // And this one answers the owner of the queue alone, by the lease of a step.
      'platform.step_cause(uuid,bytea) false',
    ].join(','),
  );
});

test('scope: a setting of the caller does not change how a head is written or read [ADR-002]', async () => {
  // PostgreSQL reads the texts inside a function the first time a connection runs it, under
  // the settings of that moment, and keeps that reading for the life of the connection. A
  // caller who ran one statement on a pooled connection must not decide what the next
  // caller reads there.
  for (const role of runtime) {
    await as(role, shared, async (client) => {
      // The first reading of this connection, with no scope, under the caller's setting.
      const { rows } = await client.query<{ firm: string | null }>(
        `SELECT set_config('standard_conforming_strings', 'off', true) AS setting,
                ${carrierNames
                  .map((name) => {
                    const isHead = name === carrierSettings.head;
                    return `set_config('${name}', ${isHead ? "repeat('0', 508)" : "''"}, true)`;
                  })
                  .join(', ')},
                platform.scope_firm()::text AS firm`,
      );
      assert.equal(rows[0]?.firm, null);
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, practices: [first] }));
        assert.equal((await read(client)).firm, firmA, `${role}: the next caller reads its scope`);
        assert.deepEqual(await seen(client), [first]);
      });
    });
    await as(role, shared, async (client) => {
      // The first writing of this connection under that setting, and the reading after it.
      await client.query('SET standard_conforming_strings = off');
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, practices: [first] }));
        assert.equal((await read(client)).firm, firmA, `${role}: written under the setting`);
      });
      await client.query('SET standard_conforming_strings = on');
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmB, all: true }));
        assert.equal((await read(client)).firm, firmB, `${role}: and after it`);
      });
    });
  }
});

test('scope: a head under another label or name reads as null [ADR-002]', async () => {
  const key = presentKey(shared);
  await as('rcm_application', shared, async (client) => {
    await inTransaction(client, async () => {
      const right = rightParts(await here(client));
      // The control: a head made here and signed with the key itself is read. So each
      // head below is refused for the one field that is wrong in it, not for its making.
      await put(client, signed(right, key));
      assert.deepEqual(await read(client), {
        firm: firmA,
        account: null,
        all: true,
        practices: [],
        has: false,
        reaches: false,
        kind: 'staff',
        origin: 'person',
        purpose: '',
        session: mine,
      });

      const wrong: [string, Carrier][] = [
        ['another label', signed({ ...right, label: 'ledgr' }, key)],
        ['another version of the format', signed({ ...right, version: 1 }, key)],
        ['the version after', signed({ ...right, version: 4 }, key)],
        [
          'lists that are not the signed ones',
          { ...signed(right, key), practices: first, permissions: 'settings.manage' },
        ],
        [
          'a list that is the signed one but for a comma',
          {
            ...signed({ ...right, practices: `${first},${second}` }, key),
            practices: `${first}${second}`,
          },
        ],
      ];
      for (const [why, forged] of wrong) {
        await put(client, forged);
        assert.deepEqual(await read(client), nothing, why);
        assert.deepEqual(await seen(client), [], why);
      }

      // The whole layout of a version, signed with the key: the head before this one had no
      // session, and each of these is a field short or long by some bytes.
      const [whole, bytes] = [headOf(right), headOf({ ...right, version: 2 })];
      const without = (head: Buffer, from: number, to: number): Buffer =>
        Buffer.concat([head.subarray(0, from), head.subarray(to)]);
      for (const [why, forged] of [
        ['the head of version 2, which has no session', without(bytes, 205, 221)],
        ['a head of version 2 with a session', bytes],
        ['the head of version 2 under the number of this one', without(whole, 205, 221)],
        ['a session one byte short', without(whole, 205, 206)],
        ['a session one byte long', Buffer.concat([whole.subarray(0, 206), whole.subarray(205)])],
        ['one byte short at its end', whole.subarray(0, -1)],
        ['one byte long at its end', Buffer.concat([whole, Buffer.alloc(1)])],
      ] as const) {
        await put(client, { ...cleared, head: carried(forged, key) });
        assert.deepEqual(await read(client), nothing, why);
        assert.deepEqual(await seen(client), [], why);
      }

      // The signed value under each other name of the carrier.
      const { head } = signed(right, key);
      for (const moved of [
        { ...cleared, practices: head },
        { ...cleared, permissions: head },
        { ...cleared, ofFirm: head },
        { ...cleared, ofAssigned: head },
        { head: '', practices: head, permissions: head, ofFirm: head, ofAssigned: head },
      ]) {
        await put(client, moved);
        assert.deepEqual(await read(client), nothing);
      }
      await client.query(`SELECT set_config('rcm.scope', $1, true)`, [head]);
      assert.deepEqual(await read(client), nothing);
    });
  });
});

test('scope: no login role can sign, read the key, or call the writer [ADR-002]', async () => {
  const write = `SELECT platform.scope_write('${firmA}', NULL, 'staff', 'person', true, '{}', '{}', '{}', gen_random_uuid(), '')`;
  for (const role of [...runtime, 'rcm_migration']) {
    await as(role, shared, async (client) => {
      // The role that only reads may ask to write: that it holds no right is what refuses.
      await client.query('SET default_transaction_read_only = off');
      await inTransaction(client, async () => {
        for (const statement of [
          write,
          'SELECT platform.scope_checked()',
          'SELECT FROM platform.scope_key',
          'SELECT inner_pad FROM platform.scope_key',
          `INSERT INTO platform.scope_key (inner_pad, outer_pad) VALUES ('\\x00', '\\x00')`,
          'DELETE FROM platform.scope_key',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
        }
        // The migration login acts as each owner, by design (record 003): it renews the
        // key, and as the owner of the scope it could read it. It serves no request.
        if (role === 'rcm_migration') return;
        for (const statement of [
          'SELECT platform.scope_key_renew()',
          'SET LOCAL ROLE rcm_owner_scope',
          'SET LOCAL SESSION AUTHORIZATION rcm_owner_scope',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
        }
      });
    });
  }
  // No function signs for a caller: the database holds none that takes a key.
  assert.equal(
    server.sql(shared, `SELECT count(*) FROM pg_proc WHERE proname ~ '^(hmac|digest|crypt)'`),
    '0',
  );
  // What a runtime role may execute of ours: the readers, the staff opener, the opener of
  // this test, the writer of audit events, the two readers of shipped tables, the four
  // functions of local dates, the three of sessions, the four of assignments, the two of roles,
  // the three of invitations, and the four of notices.
  assert.equal(
    server.sql(
      shared,
      `SELECT string_agg(p.oid::regprocedure::text, ' ' ORDER BY p.oid::regprocedure::text COLLATE "C")
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('platform', 'sample')
          AND has_function_privilege('rcm_application', p.oid, 'EXECUTE')`,
    ),
    [
      'platform.answering_version(text,date,date)',
      'platform.audit_append(text,text,uuid,text,uuid,uuid,integer,jsonb,integer,integer,bytea,uuid,text,integer,jsonb,uuid,uuid,inet,text)',
      'platform.firm_midnight(date)',
      'platform.firm_today()',
      'platform.holiday_day(text,date[],date)',
      'platform.invitation_again(uuid)',
      'platform.invitation_make(text,text)',
      'platform.invitation_revoke(uuid)',
      'platform.local_date(text,timestamp with time zone)',
      'platform.local_instant(text,date,time without time zone)',
      'platform.notice_open_of_self(uuid)',
      'platform.notice_raise(text,uuid,text,uuid,integer,date,text)',
      'platform.notices_of_self(uuid,integer)',
      'platform.notices_unopened_of_self()',
      'platform.practice_assign(uuid,uuid)',
      'platform.practice_unassign(uuid,uuid)',
      'platform.practices_assign_all(uuid)',
      'platform.practices_unassign_all(uuid)',
      'platform.role_end(uuid,text)',
      'platform.role_give(uuid,text)',
      'platform.scope_account()',
      'platform.scope_all()',
      'platform.scope_begin(text)',
      'platform.scope_firm()',
      'platform.scope_has(text)',
      'platform.scope_is_of_staff()',
      'platform.scope_kind()',
      'platform.scope_open_for_test(uuid,uuid,text,text,boolean,uuid[],text[],text[],uuid,text)',
      'platform.scope_origin()',
      'platform.scope_practices()',
      'platform.scope_purpose()',
      'platform.scope_reaches(text,uuid)',
      'platform.scope_session()',
      'platform.session_end(uuid)',
      'platform.sessions_end_of(uuid)',
      'platform.sessions_of_self()',
    ].join(' '),
  );
});

/** What `scope_reaches` is asked about here, in this order. */
const places = [null, first, second, third];
/** What it answers for each of them, and after it what `scope_has` says of the permission. */
const reachOf = async (client: Client, code: string): Promise<unknown[]> => {
  const { rows } = await client.query<{ reaches: unknown[]; has: unknown }>(
    `SELECT array_agg(platform.scope_reaches($1, place.id) ORDER BY place.at) AS reaches,
            platform.scope_has($1) AS has
       FROM unnest($2::uuid[]) WITH ORDINALITY AS place (id, at)`,
    [code, places],
  );
  return [...(rows[0]?.reaches ?? []), rows[0]?.has];
};

test('scope_reaches: how far each mark reaches, and scope_has beside it as it was [ADR-002, FR-P2-022, FR-P2-061, SR-P2-057]', async () => {
  const [yes, not] = [true, false];
  const held = [
    ['a.firm', 'firm'],
    ['b.assigned', 'assigned'],
    // Through two roles.
    ['c.both', 'assigned'],
    ['c.both', 'firm'],
    ['d.team', 'team'],
    ['e.own', 'own'],
    ['f.near', 'assigned'],
    ['f.near', 'own'],
    ['g.listed', 'assigned_listed_kinds'],
    ['h.made_up', 'Firm'],
  ] as const;
  const [permissions, marks] = [held.map(([code]) => code), held.map(([, mark]) => mark)];
  // Written by hand: the firm, an assigned practice, one that is not, one of another firm; and
  // then scope_has.
  const named: [string, boolean[]][] = [
    ['a.firm', [yes, yes, yes, yes, yes]],
    ['b.assigned', [not, yes, not, not, yes]],
    ['c.both', [yes, yes, yes, yes, yes]],
    ['d.team', [not, not, not, not, yes]],
    ['e.own', [not, not, not, not, yes]],
    ['f.near', [not, yes, not, not, yes]],
    ['g.listed', [not, not, not, not, yes]],
    ['h.made_up', [not, not, not, not, yes]],
    ['i.not_held', [not, not, not, not, not]],
    ['', [not, not, not, not, not]],
    ['a.firm,b.assigned', [not, not, not, not, not]],
  ];
  // A scope of every practice holds no list to compare with: the caller compares the firm.
  const everywhere = named.map(([code, says]): [string, boolean[]] => [
    code,
    ['b.assigned', 'f.near'].includes(code) ? [not, yes, yes, yes, yes] : says,
  ]);
  for (const role of runtime) {
    await as(role, shared, async (client) => {
      for (const [practices, all, expected] of [
        [[first], false, named],
        [[], true, everywhere],
      ] as const) {
        // The kind says who opened the scope, and nothing of how far a permission reaches.
        for (const kind of ['staff', 'job']) {
          await inTransaction(client, async () => {
            await client.query(
              opens({ firm: firmA, kind, all, practices: [...practices], permissions, marks }),
            );
            for (const [code, says] of expected) {
              assert.deepEqual(await reachOf(client, code), says, `${kind} ${String(all)} ${code}`);
            }
          });
        }
      }
      // No practice is assigned: that mark reaches none.
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, permissions, marks }));
        assert.deepEqual(await reachOf(client, 'b.assigned'), [not, not, not, not, yes]);
        const { rows } = await client.query<{ nameless: unknown }>(
          'SELECT platform.scope_reaches(NULL, NULL) AS nameless',
        );
        assert.equal(rows[0]?.nameless, false);
      });
      // The scope of a run of the platform holds no permission.
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, kind: 'platform', origin: 'platform', all: true }));
        for (const [code] of named) {
          assert.deepEqual(await reachOf(client, code), [not, not, not, not, not], code);
        }
      });
      assert.deepEqual(await reachOf(client, 'a.firm'), [null, null, null, null, null]);
    });
  }
});

test('scope_reaches: whoever may ask scope_has may ask it, the owner of access too, and nobody else [ADR-002, SR-P2-057]', () => {
  const may = (name: string): string =>
    server.sql(
      shared,
      `SELECT string_agg(r.rolname, ' ' ORDER BY r.rolname COLLATE "C") FROM pg_roles r
        WHERE NOT r.rolsuper AND r.rolname LIKE 'rcm%' AND has_function_privilege(r.rolname, '${name}', 'EXECUTE')`,
    );
  const who = [
    ...['rcm_application', 'rcm_emergency', 'rcm_job_bulk', 'rcm_job_interactive'],
    ...['rcm_job_normal', 'rcm_owner_files', 'rcm_owner_queue', 'rcm_owner_scope'],
  ];
  assert.equal(may('platform.scope_has(text)'), who.join(' '));
  // But the owner of access, which asks how far one permission reaches and never whether one is held.
  assert.equal(
    may('platform.scope_reaches(text,uuid)'),
    [...who, 'rcm_owner_access'].sort().join(' '),
  );
});

test('scope: with one setting of the carrier changed, or never set, every reader is silent [ADR-002]', async () => {
  const set = (client: Client, name: keyof Carrier, value: string): Promise<unknown> =>
    client.query('SELECT set_config($1, $2, true)', [carrierSettings[name], value]);
  await as('rcm_application', shared, async (client) => {
    for (const [name] of fields) {
      for (const value of ['', 'settings.manage,x.y']) {
        await inTransaction(client, async () => {
          await client.query(
            opens({
              firm: firmA,
              account: me,
              practices: [first],
              permissions: ['settings.manage', 'settings.manage'],
              marks: ['firm', 'assigned'],
            }),
          );
          assert.equal((await read(client)).reaches, true);
          await set(client, name, value);
          assert.deepEqual(await read(client), nothing, `${name} = '${value}'`);
        });
      }
    }
  });
  // On a connection that never held a carrier a setting is not there at all.
  for (const [missing] of fields) {
    await as('rcm_application', shared, async (client) => {
      await inTransaction(client, async () => {
        const right = signed(rightParts(await here(client)), presentKey(shared));
        for (const [name] of fields) if (name !== missing) await set(client, name, right[name]);
        assert.deepEqual(await read(client), nothing, `without ${missing}`);
        await set(client, missing, right[missing]);
        assert.equal((await read(client)).firm, firmA, `the control of ${missing}`);
      });
    });
  }
});

/** Whatever in a database asks `scope_has`: what holds code and is not one of PostgreSQL's own. */
const asksScopeHas = String.raw`
  SELECT coalesce(string_agg(what, ', ' ORDER BY what COLLATE "C"), '') FROM (
    SELECT p.oid::regprocedure::text AS what, pg_get_functiondef(p.oid) AS code
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind <> 'a'
       AND p.oid <> 'platform.scope_has(text)'::regprocedure
    UNION ALL
    SELECT 'policy ' || policyname || ' of ' || schemaname || '.' || tablename, concat(qual, ' ', with_check)
      FROM pg_policies
    UNION ALL
    SELECT 'view ' || c.oid::regclass, pg_get_viewdef(c.oid) FROM pg_class c
     WHERE c.relkind IN ('v', 'm') AND c.relnamespace <> 'pg_catalog'::regnamespace
    UNION ALL
    SELECT 'check ' || conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE contype = 'c'
    UNION ALL
    SELECT 'default of ' || d.adrelid::regclass || '.' || a.attname, pg_get_expr(d.adbin, d.adrelid)
      FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
  ) AS written
   WHERE code ~* 'scope_has"?\s*\('`;

test('scope_has: nothing in the database asks it, and each place that writes it is a decision [ADR-002, FR-P2-022]', async () => {
  // It says yes also where the mark does not reach. What a person may do is asked of
  // scope_reaches, with the practice or for the firm.
  assert.equal(server.sql(shared, asksScopeHas), '');
  const seeded = database();
  server.sql(
    seeded,
    `CREATE FUNCTION sample.asks() RETURNS boolean LANGUAGE plpgsql AS 'BEGIN RETURN platform.SCOPE_HAS (''a.b''); END';
     CREATE POLICY asks ON sample.claim_event FOR SELECT TO rcm_emergency USING (platform.scope_has('a.b'));
     CREATE VIEW sample.asks AS SELECT platform.scope_has('a.b') AS asks;
     ALTER TABLE sample.claim_event ADD CONSTRAINT asks CHECK (platform.scope_has('a.b')) NOT VALID;
     ALTER TABLE sample.claim_event ADD COLUMN asks boolean DEFAULT platform.scope_has('a.b');`,
  );
  assert.equal(
    server.sql(seeded, asksScopeHas),
    'check asks, default of sample.claim_event.asks, policy asks of sample.claim_event, sample.asks(), view sample.asks',
  );

  const root = resolve(import.meta.dirname, '../../..');
  const { stdout } = await run(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...whereCodeStands],
    { cwd: root, maxBuffer: 1 << 24 },
  );
  const uses = [...new Set(stdout.trim().split('\n'))]
    .filter((file) => existsSync(resolve(root, file)))
    .map((file): [string, number] => [
      file.replace('packages/schema/', ''),
      [...readFileSync(resolve(root, file), 'latin1').matchAll(/scope_has"?\s*\(/gi)].length,
    ])
    .filter(([, count]) => count > 0);
  assert.deepEqual(Object.fromEntries(uses), {
    // The reader itself, and the right to call it.
    'migrations/20261225030000_scope_carrier.sql': 2,
    // The rights of the owner of the queue, of the logins of the jobs and of the owner of files.
    'migrations/20261228031000_queue_owner_reads_the_scope.sql': 1,
    'migrations/20261229040100_scope_for_job_logins.sql': 1,
    'migrations/20261229080000_files_owner_reads_what_a_scope_holds.sql': 1,
    // Policies and functions that later files replaced: none of them asks it now.
    'migrations/20261225040000_identity_tables.sql': 3,
    'migrations/20261228031300_job_open_and_enqueue.sql': 1,
    'migrations/20261229020500_role_grant_for_staff.sql': 1,
    'migrations/20261229020600_practice_assignment_for_staff.sql': 1,
    'migrations/20261229020700_location_setting_for_staff.sql': 1,
    'migrations/20261229080400_document_gate.sql': 2,
    // How a function is named, in a comment.
    'src/functions.ts': 1,
  });
});

test('scope: a scope is written once in a transaction [ADR-002]', async () => {
  const open = opens({ firm: firmA, all: true });
  const another = opens({ firm: firmB, all: true });
  for (const role of runtime) {
    await as(role, shared, async (client) => {
      await inTransaction(client, async () => {
        assert.equal(await attempt(client, open), 1);
        assert.equal(await attempt(client, another), alreadyUnderWay, 'a second scope');
        assert.equal(await attempt(client, open), alreadyUnderWay, 'the same scope again');
        assert.equal((await read(client)).firm, firmA, 'the first scope stands');

        await put(client, cleared);
        assert.equal(
          await attempt(client, another),
          alreadyUnderWay,
          'after the carrier was cleared',
        );
        await client.query('RESET ALL');
        assert.deepEqual(await read(client), nothing, 'RESET ALL clears the carrier');
        assert.equal(await attempt(client, another), alreadyUnderWay, 'after RESET ALL');
      });

      await inTransaction(client, async () => {
        await client.query('SAVEPOINT before');
        await client.query(open);
        const held = await carrier(client);
        await client.query('ROLLBACK TO before');
        assert.deepEqual(await read(client), nothing, 'the scope went with the savepoint');
        assert.equal(
          await attempt(client, another),
          alreadyUnderWay,
          'after a rollback to a savepoint',
        );
        // The one head this transaction ever had may be put back: it is the same scope.
        await put(client, held);
        assert.equal((await read(client)).firm, firmA);
      });

      await inTransaction(client, async () => {
        // Whatever gives the transaction its identifier: a write does.
        await client.query('SELECT pg_current_xact_id()');
        assert.equal(await attempt(client, open), alreadyUnderWay, 'after a write');
        assert.deepEqual(await read(client), nothing);
      });

      await inTransaction(client, async () => {
        // A call that is refused for what it was given took no identifier.
        const refused: [string, Parameters<typeof opens>[0]][] = [
          ['a kind outside the list', { firm: firmA, kind: 'owner' }],
          ['an origin outside the list', { firm: firmA, origin: 'somebody' }],
          ['a purpose of 64 bytes', { firm: firmA, purpose: 'a'.repeat(64) }],
          ['a purpose that is no code', { firm: firmA, purpose: 'Erase, all' }],
          ['a permission with a comma', { firm: firmA, permissions: ['a.b,c.d'] }],
          ['an empty permission', { firm: firmA, permissions: [''] }],
          ['a permission with a capital', { firm: firmA, permissions: ['Reports.read'] }],
          ['a permission with a space', { firm: firmA, permissions: ['reports read'] }],
          ['a permission that starts with a digit', { firm: firmA, permissions: ['1.read'] }],
          ['the empty firm', { firm: '00000000-0000-0000-0000-000000000000' }],
          ['the empty account', { firm: firmA, account: '00000000-0000-0000-0000-000000000000' }],
        ];
        for (const [why, stated] of refused) {
          assert.equal(await attempt(client, opens(stated)), badArgument, why);
        }
        for (const [why, statement] of [
          [
            'no firm',
            `SELECT platform.scope_open_for_test(NULL, NULL, 'staff', 'person', true, '{}', '{}', '{}', NULL, '')`,
          ],
          [
            'no list',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, NULL, '{}', '{}', NULL, '')`,
          ],
          [
            'no mark',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', NULL, '{}', '{}', '{}', NULL, '')`,
          ],
          [
            'a practice that is null',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', false, ARRAY[NULL]::uuid[], '{}', '{}', NULL, '')`,
          ],
          [
            'a permission that is null',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', ARRAY[NULL]::text[], '{firm}', NULL, '')`,
          ],
          [
            'no purpose',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{}', '{}', NULL, NULL)`,
          ],
          [
            'no list of marks',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{}', NULL::text[], NULL, '')`,
          ],
          [
            'a permission without its mark',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{a.b,c.d}', '{firm}', NULL, '')`,
          ],
          [
            'a mark without its permission',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{a.b}', '{firm,firm}', NULL, '')`,
          ],
          [
            'a mark that is null',
            `SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{a.b}', ARRAY[NULL]::text[], NULL, '')`,
          ],
        ] as const) {
          assert.equal(await attempt(client, statement), badArgument, why);
        }
        assert.equal(await attempt(client, opens({ firm: firmA, purpose: 'a'.repeat(63) })), 1);
        assert.equal((await read(client)).purpose, 'a'.repeat(63));
      });

      // The next transaction on the connection is allowed.
      await inTransaction(client, async () => {
        assert.equal(await attempt(client, another), 1);
        assert.equal((await read(client)).firm, firmB);
      });
    });
  }
});

test('scope_session: the writer takes a session for a person’s scope, and none for any other [ADR-002, ADR-004, LD-214]', async () => {
  const nobody = '00000000-0000-0000-0000-000000000000';
  await as('postgres', shared, async (client) => {
    const write = (kind: string, session: string | null) => ({
      text: `SELECT platform.scope_write($1, $2, $3, 'person', true, '{}', '{}', '{}', $4, '')`,
      values: [firmA, me, kind, session],
    });
    for (const [kind, right] of [
      ['staff', mine],
      ['portal', mine],
      ['operator', mine],
      ['job', null],
      ['platform', null],
      ['link', null],
    ] as const) {
      await inTransaction(client, async () => {
        const wrong = right === null ? mine : null;
        assert.equal(await attempt(client, write(kind, wrong)), badArgument, kind);
        assert.equal(await attempt(client, write(kind, nobody)), badArgument, `${kind} of nobody`);
        // What was refused wrote nothing, so the right one is still the first.
        assert.equal(await attempt(client, write(kind, right)), 1, kind);
        assert.deepEqual([(await read(client)).kind, (await read(client)).session], [kind, right]);
      });
    }
  });
});

test('scope_session: a session stands beside a purpose of any length, and is read by whoever reads the account [ADR-002, LD-214]', async () => {
  await as('rcm_application', shared, async (client) => {
    for (const length of [0, 1, 62, 63]) {
      const purpose = 'a'.repeat(length);
      await inTransaction(client, async () => {
        await client.query(opens({ firm: firmA, account: me, session: mine, purpose }));
        const said = await read(client);
        assert.deepEqual([said.session, said.purpose], [mine, purpose]);
        // The head holds it, and no setting beside the head does.
        const { head, ...beside } = await carrier(client);
        assert.equal(head.length, 508 + 2 * length);
        assert.ok(head.includes(mine.replaceAll('-', '')));
        assert.deepEqual(Object.values(beside), ['', '', '', '']);
      });
    }
  });
  const may = (reader: string): string =>
    server.sql(
      shared,
      `SELECT string_agg(r.rolname, ' ' ORDER BY r.rolname COLLATE "C") FROM pg_roles r
        WHERE NOT r.rolsuper AND r.rolname LIKE 'rcm%' AND has_function_privilege(r.rolname, '${reader}', 'EXECUTE')`,
    );
  const who = [
    ...['rcm_application', 'rcm_emergency', 'rcm_job_bulk', 'rcm_job_interactive'],
    ...['rcm_job_normal', 'rcm_owner_audit', 'rcm_owner_files', 'rcm_owner_queue'],
    ...['rcm_owner_scope', 'rcm_owner_session'],
  ];
  // And the owner of notices, which asks who did it and not from which session; that of access asks
  // both, for the event of an invitation that expired.
  assert.equal(
    may('platform.scope_account()'),
    [...who, 'rcm_owner_access', 'rcm_owner_notice'].sort().join(' '),
  );
  assert.equal(may('platform.scope_session()'), [...who, 'rcm_owner_access'].sort().join(' '));
});

test('scope: a head reads nothing under another transaction identifier [ADR-002]', async () => {
  const key = presentKey(shared);
  await as('rcm_application', shared, async (client) => {
    // A head signed with the key itself, wrong only in what binds it to this transaction.
    await inTransaction(client, async () => {
      const where = await here(client);
      const right = rightParts(where);
      await put(client, signed(right, key));
      assert.equal((await read(client)).firm, firmA, 'the control');
      const start = Buffer.from(where.start, 'hex');
      start.writeUInt8(start.readUInt8(7) ^ 1, 7);
      for (const [why, parts] of [
        ['another backend', { ...right, process: where.process + 1 }],
        ['another start', { ...right, start: start.toString('hex') }],
        ['the identifier before', { ...right, identifier: where.identifier - 1n }],
        ['the identifier after', { ...right, identifier: where.identifier + 1n }],
      ] as const) {
        await put(client, signed(parts, key));
        assert.deepEqual(await read(client), nothing, why);
      }
    });

    // A transaction without an identifier reads nothing, whatever the head says.
    await inTransaction(client, async () => {
      const { rows } = await client.query<{ process: number; start: string }>(
        `SELECT pg_backend_pid() AS process, encode(timestamptz_send(now()), 'hex') AS start`,
      );
      assert.ok(rows[0]);
      for (const identifier of [0n, 1n]) {
        await put(client, signed(rightParts({ ...rows[0], identifier }), key));
        assert.deepEqual(await read(client), nothing);
      }
    });

    // Two transactions in one message start at the same instant on the same backend. The
    // pooler refuses such a message; here it is sent, and only the identifier differs.
    const keep = (to: string, from: string, local: boolean): string =>
      carrierNames
        .map((name) => name.replace('rcm.scope_', ''))
        .map(
          (name) =>
            `set_config('${to}_${name}', current_setting('${from}_${name}'), ${String(local)})`,
        )
        .join(', ');
    const facts = `SELECT now()::text AS start, pg_backend_pid() AS process, platform.scope_firm()::text AS firm`;
    const results = (await client.query(`
      BEGIN;
      SELECT platform.scope_open_for_test('${firmA}', NULL, 'staff', 'person', true, '{}', '{}', '{}', NULL, '');
      SELECT ${keep('test.kept', 'rcm.scope', false)};
      ${facts};
      COMMIT;
      BEGIN;
      SELECT pg_current_xact_id();
      SELECT ${keep('rcm.scope', 'test.kept', true)};
      ${facts};
      COMMIT;
    `)) as unknown as { rows: { start: string; process: number; firm: string | null }[] }[];
    const [one, two] = [results[3]?.rows[0], results[8]?.rows[0]];
    assert.ok(one && two);
    assert.equal(one.firm, firmA);
    assert.deepEqual(
      [two.start, two.process],
      [one.start, one.process],
      'same start, same backend',
    );
    assert.equal(two.firm, null);
  });
});

test('scope: a parallel plan under a policy returns the serial plan’s rows [ADR-002]', async () => {
  const name = database();
  server.sql(
    name,
    `INSERT INTO sample.claim_event (firm_id, practice_id, note)
     SELECT f.firm::uuid, f.practice::uuid, 'row ' || n
       FROM generate_series(1, 20000) n,
            (VALUES ('${firmA}', '${first}'), ('${firmA}', '${second}'), ('${firmB}', '${third}')) f (firm, practice);
     ANALYZE sample.claim_event;`,
  );
  const question = `SELECT count(*)::integer AS rows, sum(hashtext(note))::text AS content FROM sample.claim_event`;
  await as('rcm_application', name, async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens({ firm: firmA, practices: [second] }));
      await client.query('SET LOCAL max_parallel_workers_per_gather = 0');
      const ask = async (): Promise<unknown> => (await client.query(question)).rows[0];
      const serial = (await client.query<{ rows: number }>(question)).rows[0];
      assert.equal(serial?.rows, 20001);

      await client.query(`
        SET LOCAL max_parallel_workers_per_gather = 2;
        SET LOCAL parallel_setup_cost = 0;
        SET LOCAL parallel_tuple_cost = 0;
        SET LOCAL min_parallel_table_scan_size = 0;
      `);
      const { rows: plan } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${question}`,
      );
      const text = plan.map((line) => line['QUERY PLAN']).join('\n');
      assert.match(text, /Workers Launched: [12]/, text);
      assert.deepEqual(await ask(), serial);
    });
  });
  // The readers run in the leader, whose process number the head holds.
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(DISTINCT p.provolatile::text || p.proparallel::text, ',')
         FROM pg_proc p
        WHERE p.pronamespace = 'platform'::regnamespace
          AND p.proname ~ '^scope_(firm|account|kind|origin|all|practices|has|reaches|purpose|session|checked)$'`,
    ),
    'sr',
  );
});

test('scope: the key before the present one verifies for an hour [ADR-002]', async () => {
  const name = database();
  const renew = (): string => server.sql(name, 'SELECT platform.scope_key_renew()');
  const age = (minutes: number): string =>
    server.sql(
      name,
      `UPDATE platform.scope_key SET made_at = made_at - interval '${String(minutes)} minutes'`,
    );
  const [one = ''] = pads(name);
  // The key is 64 bytes of chance: its four parts are not one part four times.
  const key = keyOf(one);
  assert.equal(key.length, 64);
  assert.equal(
    new Set([0, 16, 32, 48].map((at) => key.subarray(at, at + 16).toString('hex'))).size,
    4,
  );

  await as('rcm_application', name, async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens({ firm: firmA, all: true, session: mine }));
      const held = await carrier(client);
      const parts = { ...rightParts(await here(client)) };
      assert.equal(held.head, carried(headOf(parts), keyOf(one)), 'signed with the present key');

      renew();
      const [, two = ''] = pads(name);
      assert.notEqual(two, one);
      assert.equal((await read(client)).firm, firmA, 'the key before, within the hour');

      age(59);
      assert.equal((await read(client)).firm, firmA, 'the key before, 59 minutes on');
      age(2);
      assert.deepEqual(await read(client), nothing, 'the key before, after the hour');
      await put(client, signed(parts, keyOf(two)));
      assert.equal((await read(client)).firm, firmA, 'the present key has no hour');
      await put(client, held);
      age(-61);
      assert.equal((await read(client)).firm, firmA);

      // A third key beside the two: the oldest is no longer one of the two that count.
      server.sql(
        name,
        `INSERT INTO platform.scope_key (inner_pad, outer_pad)
         VALUES (decode(repeat('ab', 64), 'hex'), decode(repeat('cd', 64), 'hex'))`,
      );
      assert.deepEqual(await read(client), nothing, 'two newer keys exist');
      server.sql(
        name,
        `DELETE FROM platform.scope_key WHERE inner_pad = decode(repeat('ab', 64), 'hex')`,
      );
      assert.equal((await read(client)).firm, firmA);

      // The next renewal removes it.
      renew();
      assert.deepEqual(pads(name).slice(0, 1), [two]);
      assert.equal(pads(name).length, 2);
      assert.deepEqual(await read(client), nothing, 'its key is gone');
    });

    await inTransaction(client, async () => {
      await client.query(opens({ firm: firmA, all: true, session: mine }));
      const [, three = ''] = pads(name);
      const parts = rightParts(await here(client));
      assert.equal((await carrier(client)).head, carried(headOf(parts), keyOf(three)));
    });

    // Without a key nothing is signed and nothing is read.
    server.sql(name, 'DELETE FROM platform.scope_key');
    await inTransaction(client, async () => {
      assert.equal(await attempt(client, opens({ firm: firmA, all: true })), noKey);
    });
    await inTransaction(client, async () => {
      const parts = rightParts(await here(client));
      await put(client, signed(parts, keyOf(one)));
      assert.deepEqual(await read(client), nothing);
    });
  });

  // The key of a database is its own.
  assert.notEqual(pads(database())[0], pads(shared)[0]);

  // A clock that stepped back: the keys there are lie ahead, and the new one is still the
  // newest, so it is the one that signs and the oldest is the one that goes.
  const ahead = database();
  server.sql(ahead, 'SELECT platform.scope_key_renew()');
  server.sql(ahead, `UPDATE platform.scope_key SET made_at = made_at + interval '10 minutes'`);
  const before = pads(ahead);
  server.sql(ahead, 'SELECT platform.scope_key_renew()');
  const after = pads(ahead);
  assert.equal(after.length, 2);
  assert.equal(after[0], before[1], 'the newer of the two stays');
  assert.ok(!before.includes(after[1] ?? ''), 'and the new key is the present one');

  // Every migration run makes a key and keeps the newest two.
  const run = server.createDatabase();
  server.sql(run, renderBootstrap(owners, logins));
  const made: string[][] = [];
  for (let runs = 0; runs < 3; runs += 1) {
    await migrate({
      url: server.url(run, 'rcm_migration'),
      folder: resolve(import.meta.dirname, '../migrations'),
      monthsAhead: null,
    });
    made.push(pads(run));
  }
  assert.deepEqual(
    made.map((keys) => keys.length),
    [1, 2, 2],
  );
  assert.deepEqual(made[2]?.[0], made[1]?.[1], 'the oldest went');
  assert.equal(new Set(made.flat()).size, 3);
});

test('functions: the scope readers take no firm or account, and one takes a practice to judge it [ADR-002]', () => {
  const readersDeclared = functions.filter(({ reader }) => reader);
  assert.deepEqual(readersDeclared.map(functionId).sort(), [
    'platform.scope_account()',
    'platform.scope_all()',
    'platform.scope_firm()',
    'platform.scope_has(text)',
    'platform.scope_is_of_staff()',
    'platform.scope_kind()',
    'platform.scope_origin()',
    'platform.scope_practices()',
    'platform.scope_purpose()',
    'platform.scope_reaches(text,uuid)',
    'platform.scope_session()',
  ]);
  // In the database: nothing a runtime role may execute takes an identifier, but the
  // writer of audit events. It names what was acted on; the firm and the actor it takes
  // from the scope, and a practice it is given has to be one the scope holds (audit.test.ts).
  // And scope_reaches is asked about a practice: it says whether the scope reaches it.
  // And the two that end sessions, which name a session or a user inside the scope's own
  // person or firm (session-end.test.ts). And the four that say who may see which practice,
  // which name a user and a practice of that firm (practice-assignment.test.ts). And the two that
  // say who holds which role, which name a user of it (role-grant.test.ts). And two of the three
  // that say whom it invites, which name an invitation of it (invitation.test.ts). And the one that
  // raises a notice, which names what it tells of and never who is told (notice-raise.test.ts).
  // And the two that list and open notices, which name one of the scope's own person (notice-read.test.ts).
  assert.equal(
    server.sql(
      database(),
      `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'platform' AND p.proname NOT IN ('scope_open_for_test', 'audit_append', 'scope_reaches', 'session_end', 'sessions_end_of',
                                'practice_assign', 'practice_unassign', 'practices_assign_all', 'practices_unassign_all',
                                'role_give', 'role_end', 'invitation_again', 'invitation_revoke',
                                'notice_raise', 'notices_of_self', 'notice_open_of_self')
          AND (has_function_privilege('rcm_application', p.oid, 'EXECUTE')
               OR has_function_privilege('rcm_emergency', p.oid, 'EXECUTE'))
          AND p.proargtypes::oid[] && ARRAY['uuid'::regtype::oid, 'uuid[]'::regtype::oid]`,
    ),
    '0',
  );
});

test('functions: an undeclared function with its owner’s rights, a changed body and a loose search path are each reported [ADR-041]', async () => {
  const name = database();
  const all = [...tables, ...samples];
  const opener =
    'platform.scope_open_for_test(uuid,uuid,text,text,boolean,uuid[],text[],text[],uuid,text)';
  const bodies = await functionBodies(server.url(name));
  const declared: DeclaredFunction[] = [...functions, openerDeclared(bodies[opener] ?? '')];
  const differences = (list = declared): Promise<string[]> =>
    catalogueDifferences(server.url(name), all, null, list);
  /** What the change makes the check say; the change is then taken back. */
  const after = async (change: string, back: string): Promise<string[]> => {
    server.sql(name, change);
    const found = await differences();
    server.sql(name, back);
    return found;
  };

  assert.deepEqual(await differences(), []);
  // The opener of the tests is no function of the product, and the check says so.
  assert.deepEqual(await differences(functions), [
    `${opener}: runs with its owner's rights and is not declared in functions.ts`,
  ]);

  const firm = 'platform.scope_firm()';
  const pinned = `${firm}: its definition is not the one in function-bodies.json`;
  const original = server.sql(name, `SELECT pg_get_functiondef('${firm}'::regprocedure)`);
  // A reader that answers without the verification: the seeded fault of record 002.
  assert.deepEqual(
    await after(
      `CREATE OR REPLACE FUNCTION platform.scope_firm() RETURNS uuid
         LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
         RETURN nullif(current_setting('rcm.scope_firm', true), '')::uuid`,
      original,
    ),
    [pinned],
  );
  assert.deepEqual(await differences(), [], 'the definition is back');

  const fixed = `ALTER FUNCTION ${firm} SET search_path = pg_catalog, pg_temp`;
  const loose = `${firm}: its search path is not fixed to pg_catalog, pg_temp`;
  assert.deepEqual(await after(`ALTER FUNCTION ${firm} RESET search_path`, fixed), [pinned, loose]);
  assert.deepEqual(
    await after(`ALTER FUNCTION ${firm} SET search_path = platform, pg_catalog`, fixed),
    [pinned, loose],
  );
  assert.deepEqual(await after(`ALTER FUNCTION ${firm} SET search_path = pg_catalog`, fixed), [
    pinned,
    loose,
  ]);
  const checked = 'platform.scope_checked()';
  assert.deepEqual(
    await after(
      `ALTER FUNCTION ${checked} RESET search_path`,
      `ALTER FUNCTION ${checked} SET search_path = pg_catalog, pg_temp`,
    ),
    [
      `${checked}: its definition is not the one in function-bodies.json`,
      `${checked}: its search path is not fixed to pg_catalog, pg_temp`,
    ],
    'a function in a language that reads names when it runs needs the path too',
  );

  const notAReader = `${firm}: a scope reader is stable and parallel restricted, and this one is not`;
  assert.deepEqual(
    await after(
      `ALTER FUNCTION ${firm} PARALLEL SAFE`,
      `ALTER FUNCTION ${firm} PARALLEL RESTRICTED`,
    ),
    [notAReader, pinned],
  );
  assert.deepEqual(
    await after(`ALTER FUNCTION ${firm} VOLATILE`, `ALTER FUNCTION ${firm} STABLE`),
    [notAReader, pinned],
  );

  const write = 'platform.scope_write(uuid,uuid,text,text,boolean,uuid[],text[],text[],uuid,text)';
  assert.deepEqual(
    await after(
      `GRANT EXECUTE ON FUNCTION ${write} TO rcm_application`,
      `REVOKE EXECUTE ON FUNCTION ${write} FROM rcm_application`,
    ),
    [`${write}: rcm_application may execute it, and functions.ts does not say so`],
  );
  // A role that cannot log in counts too: a function of its own could then call the writer.
  assert.deepEqual(
    await after(
      `GRANT EXECUTE ON FUNCTION ${write} TO rcm_owner_tables`,
      `REVOKE EXECUTE ON FUNCTION ${write} FROM rcm_owner_tables`,
    ),
    [`${write}: rcm_owner_tables may execute it, and functions.ts does not say so`],
  );
  assert.deepEqual(
    await after(
      `REVOKE EXECUTE ON FUNCTION ${firm} FROM rcm_emergency`,
      `GRANT EXECUTE ON FUNCTION ${firm} TO rcm_emergency`,
    ),
    [`${firm}: rcm_emergency may not execute it, and functions.ts says so`],
  );
  assert.deepEqual(
    await after(
      `ALTER FUNCTION ${firm} OWNER TO rcm_owner_tables`,
      `ALTER FUNCTION ${firm} OWNER TO rcm_owner_scope`,
    ),
    [
      `${firm}: belongs to rcm_owner_tables, and functions.ts says rcm_owner_scope`,
      `${firm}: runs with the rights of rcm_owner_tables, and nothing may run as the owner of tables`,
    ],
  );
  assert.deepEqual(
    await after(
      `ALTER FUNCTION ${firm} SECURITY INVOKER`,
      `ALTER FUNCTION ${firm} SECURITY DEFINER`,
    ),
    [pinned, `${firm}: runs with its caller's rights, and functions.ts says its owner's`],
  );
  const floor = 'platform.uuid7_floor(timestamp with time zone)';
  assert.deepEqual(
    await after(
      `ALTER FUNCTION ${floor} SECURITY DEFINER`,
      `ALTER FUNCTION ${floor} SECURITY INVOKER`,
    ),
    [
      `${floor}: its definition is not the one in function-bodies.json`,
      `${floor}: its search path is not fixed to pg_catalog, pg_temp`,
      `${floor}: runs with its owner's rights, and functions.ts says its caller's`,
      `${floor}: runs with the rights of rcm_owner_tables, and nothing may run as the owner of tables`,
    ],
  );
  assert.deepEqual(
    await after(
      `SET ROLE rcm_owner_tables;
       CREATE AGGREGATE sample.total(integer) (SFUNC = pg_catalog.int4pl, STYPE = integer)`,
      'DROP AGGREGATE sample.total(integer)',
    ),
    ['sample.total(integer): an aggregate, and the list of functions holds none'],
  );

  // A procedure is pinned like a function, and a declaration without a pin matches nothing.
  const work = 'sample.work()';
  const made = (answer: number): string =>
    server.sql(
      name,
      `SET ROLE rcm_owner_tables;
       CREATE OR REPLACE PROCEDURE sample.work() LANGUAGE sql BEGIN ATOMIC SELECT ${String(answer)}; END`,
    );
  made(1);
  const workDeclared = (body: string): DeclaredFunction[] => [
    ...declared,
    {
      name: 'sample.work',
      arguments: [],
      owner: 'rcm_owner_tables',
      definer: false,
      execute: [],
      body,
    },
  ];
  const first = (await functionBodies(server.url(name)))[work] ?? '';
  assert.deepEqual(await differences(workDeclared(first)), []);
  assert.deepEqual(await differences(workDeclared('')), [
    `${work}: its definition is not the one in function-bodies.json`,
  ]);
  made(2);
  assert.deepEqual(await differences(workDeclared(first)), [
    `${work}: its definition is not the one in function-bodies.json`,
  ]);
  server.sql(name, 'DROP PROCEDURE sample.work()');
  assert.deepEqual(
    await after(
      `SET ROLE rcm_owner_tables; CREATE FUNCTION sample.helper() RETURNS integer LANGUAGE sql RETURN 1`,
      'DROP FUNCTION sample.helper()',
    ),
    ['sample.helper(): not declared in functions.ts'],
  );
  assert.deepEqual(await differences(), [], 'every change was taken back');

  server.sql(name, 'DROP FUNCTION platform.scope_purpose()');
  assert.deepEqual(await differences(), [
    'platform.scope_purpose(): declared in functions.ts and not in the database',
  ]);
});

test('functions: an owner runs no function of another owner with its own rights [ADR-002, ADR-003, ADR-004]', async () => {
  // Such a function runs with the rights of who calls it, and its owner can change what it does:
  // so it could reach whatever the caller may. Of all owners that of the scope reads the key.
  const borrowed = `
    SELECT coalesce(string_agg(o.rolname || ' ' || p.oid::regprocedure, ', '
                               ORDER BY o.rolname COLLATE "C", p.oid::regprocedure::text), '')
      FROM pg_proc p, pg_roles o
     WHERE o.rolname IN (${owners.map(({ name }) => `'${name}'`).join(', ')})
       AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
       AND p.proowner <> o.oid AND NOT p.prosecdef AND has_function_privilege(o.oid, p.oid, 'EXECUTE')`;
  const name = database();
  assert.equal(server.sql(name, borrowed), '');
  server.sql(
    name,
    `SET ROLE rcm_owner_session;
     CREATE FUNCTION platform.lent() RETURNS integer LANGUAGE sql RETURN 1;
     CREATE FUNCTION platform.lent_safely() RETURNS integer LANGUAGE sql SECURITY DEFINER RETURN 1;
     GRANT EXECUTE ON FUNCTION platform.lent(), platform.lent_safely() TO rcm_owner_scope;`,
  );
  assert.equal(server.sql(name, borrowed), 'rcm_owner_scope platform.lent()');

  // What the opener asks about a session is its own: the owner of sessions cannot change it.
  await as('postgres', name, async (client) => {
    await client.query('SET ROLE rcm_owner_session');
    const { rows } = await client.query<{ made: string }>(
      `SELECT pg_get_functiondef(oid) AS made FROM pg_proc WHERE proname = 'session_limit'`,
    );
    assert.equal(rows.length, 1);
    await assert.rejects(
      client.query(rows[0]?.made ?? ''),
      /must be owner of function session_limit/,
    );
  });
});

test('scope: the cost of a reader is printed', async (t) => {
  const calls = 2000;
  await as('rcm_application', shared, async (client) => {
    await inTransaction(client, async () => {
      await client.query(
        opens({
          firm: firmA,
          practices: Array.from({ length: 40 }, (_, index) => uuid(String(index + 10))),
          permissions: Array.from({ length: 30 }, (_, index) => `area.right_${String(index)}`),
        }),
      );
      const timed = async (reader: string): Promise<number> => {
        const started = process.hrtime.bigint();
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(${reader})::integer AS n FROM generate_series(1, ${String(calls)})`,
        );
        assert.equal(rows[0]?.n, calls);
        return Number(process.hrtime.bigint() - started) / 1000 / calls;
      };
      await timed('platform.scope_firm()');
      const firm = await timed('platform.scope_firm()');
      const practices = await timed('platform.scope_practices()');
      t.diagnostic(
        `one verification with 40 practices and 30 permissions: ${firm.toFixed(1)} µs for the firm, ${practices.toFixed(1)} µs for the list`,
      );
    });
  });
});
