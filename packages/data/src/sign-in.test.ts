import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import {
  enrolledPasskey,
  keptChallenge,
  productDatabase,
  productPooler,
  signedIn,
  tables,
  type Ask,
  type EnrolledPasskey,
  type SignedIn,
} from '@rcm/test-product';
import { Client } from 'pg';
import { openDatabase, openResolver } from './index.ts';

const server = startServer();
after(() => {
  server.stop();
});

const [firm, account] = [
  '0193d000-0000-7000-8000-00000000000a',
  '0193d000-0000-7000-8000-0000000000c1',
];
let name: string;
let pooler: Pooler;
before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${account}', '${firm}', 'firm_user', 'active');`,
  );
  pooler = await productPooler(server);
});

/** A connection of the sign-in program, which logs in directly. */
async function asProgram<T>(work: (ask: Ask) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: server.url(name, 'rcm_sign_in') });
  await client.connect();
  const ask: Ask = async <Row>(text: string, values: readonly unknown[] = []) =>
    (await client.query({ text, values: [...values] })).rows as Row[];
  try {
    return await work(ask);
  } finally {
    await client.end();
  }
}
/** The passkey as it stands, and the events and live sessions of the person in their order. */
const standing = ({ id }: EnrolledPasskey): string[] =>
  server
    .sql(
      name,
      `SELECT signature_count || ' ' || backup_state || ' ' || (last_used_at IS NOT NULL)
         FROM identity.passkey WHERE id = '${id}';
       SELECT concat_ws(' ', action, reason_code) FROM audit.event ORDER BY id;`,
    )
    .split('\n');
const live = (): string =>
  server.sql(
    name,
    `SELECT string_agg(id::text, ' ' ORDER BY id) FROM identity.session WHERE state = 'active'`,
  );
const cleared = (): void => {
  server.sql(name, 'DELETE FROM identity.session; TRUNCATE audit.event CASCADE;');
};
const opened = (end: SignedIn): { session: string; token: string } => {
  assert.ok(end.session !== null, JSON.stringify(end));
  return end;
};

test('sign-in: a passkey answers a kept challenge, and the session that opens resolves and opens a scope [FR-P1-010, SR-P1-019, ADR-004, LD-231]', async () => {
  cleared();
  const synced = await enrolledPasskey(server, name, { firm, account }, { synced: true });
  const counting = await enrolledPasskey(server, name, { firm, account });
  await asProgram(async (ask) => {
    let last = '';
    for (const [passkey, after] of [
      [synced, '0 true true'],
      [counting, '2 false true'],
    ] as const) {
      cleared();
      const of = await keptChallenge(ask);
      const { session, token } = opened(await signedIn(ask, passkey.authenticator.signIn(of), of));
      assert.deepEqual(standing(passkey), [after, 'session.signed_in']);
      assert.equal(live(), session);
      last = token;
    }
    const resolver = openResolver(pooler.url(name, 'rcm_resolve'), { connections: 1 });
    const database = openDatabase({
      connectionString: pooler.url(name, 'rcm_application'),
      tables,
      connections: 1,
    });
    try {
      const session = live();
      assert.deepEqual(await resolver.resolve(last, true), {
        sessionId: session,
        firmId: firm,
        accountId: account,
      });
      const answer = await database.inScope(last, (tx) => Promise.resolve(tx.principal.accountId));
      assert.deepEqual(answer.opened && answer.value, account);
    } finally {
      await resolver.close();
      await database.end();
    }
  });
});

test('sign-in: an answer that is sent again finds nothing, and one over a session ends it [FR-P1-141, SR-P1-019, ADR-056, LD-231]', async () => {
  cleared();
  const passkey = await enrolledPasskey(server, name, { firm, account });
  await asProgram(async (ask) => {
    const of = await keptChallenge(ask);
    const answer = passkey.authenticator.signIn(of);
    const first = opened(await signedIn(ask, answer, of));
    assert.deepEqual(await signedIn(ask, answer, of), { session: null, why: null });
    assert.deepEqual(standing(passkey), ['2 false true', 'session.signed_in']);
    const again = await keptChallenge(ask);
    const second = opened(
      await signedIn(ask, passkey.authenticator.signIn(again), again, { oldToken: first.token }),
    );
    assert.equal(live(), second.session);
  });
});

test('sign-in: an answer that is refused opens nothing, leaves its reason, and its challenge is spent [SR-P1-013, SR-P1-019, LD-231]', async () => {
  const passkey = await enrolledPasskey(server, name, { firm, account }, { counter: 5 });
  const { authenticator } = passkey;
  await asProgram(async (ask) => {
    for (const [why, changes] of [
      ['origin', { origin: 'https://staff.invalid.example' }],
      ['relying_party', { relyingParty: 'portal.invalid' }],
      ['challenge', { challenge: randomBytes(32).toString('base64url') }],
      ['user_verification', { userVerified: false }],
      ['counter', { counter: 5 }],
      ['backup', { backupEligible: true }],
    ] as const) {
      cleared();
      const of = await keptChallenge(ask);
      assert.deepEqual(await signedIn(ask, authenticator.signIn(of, changes), of), {
        session: null,
        why,
      });
      assert.deepEqual(standing(passkey), ['5 false false', `session.sign_in_failed ${why}`]);
      assert.equal(live(), '');
      // An answer that is right comes too late.
      assert.deepEqual(await signedIn(ask, authenticator.signIn(of), of), {
        session: null,
        why: null,
      });
    }
  });
});
