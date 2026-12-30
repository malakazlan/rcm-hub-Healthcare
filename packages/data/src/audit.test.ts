import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { after, before, test } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  DatabaseError,
  Refused,
  openDatabase,
  type ActTransaction,
  type AuditEvent,
  type Database,
  type DatabaseOptions,
  type Lockable,
} from './index.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
let db: Database;
/** What the database was told of events that could not be written. */
const unrecorded: { action: string; reason: unknown }[] = [];
/** Every database this file opened, to close them at the end. */
const opened: Database[] = [];
/**
 * A test that hangs is ended by its own time-out, which does not keep the process alive:
 * without this the process would end first, and every later test with it.
 */
const awake = setInterval(() => undefined, 1000);
after(async () => {
  clearInterval(awake);
  await Promise.all(opened.map((database) => database.end()));
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const [a1, b1] = [uuid('a1'), uuid('b1')];
const people = {
  adminA: { account: uuid('c1'), firm: firmA, session: uuid('e1') },
  billerA: { account: uuid('c2'), firm: firmA, session: uuid('e2') },
  adminB: { account: uuid('d1'), firm: firmB, session: uuid('e3') },
  // Each for one test: the session of the first is ended there.
  leaverA: { account: uuid('c3'), firm: firmA, session: uuid('e4') },
  leaverB: { account: uuid('d2'), firm: firmB, session: uuid('e5') },
} as const;
type Person = keyof typeof people;

/** A token as sign-in will make one. Invented here, from a name. */
const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
${Object.values(people)
  .map(({ account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`)
  .join(', ')};
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
${Object.values(people)
  .map(({ account, firm }) => `('${firm}', '${account}', true, NULL, 'in_force')`)
  .join(', ')};
INSERT INTO identity.session
  (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES
${Object.entries(people)
  .map(
    ([who, { account, firm, session }]) =>
      `('${session}', '${firm}', '${account}', decode('${hashOf(tokenOf(who))}', 'hex'),
        clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
  )
  .join(', ')};
INSERT INTO audit.action (code, class, detail_keys) VALUES
  ('note.add', 'change', '{count}'), ('note.view', 'view', '{}'), ('note.list', 'list', '{}');
INSERT INTO audit.record_type (code, of_practice) VALUES ('note', false);
INSERT INTO audit.reason_code (code) VALUES ('invented_reason');

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application;
CREATE TABLE sample.note (
  id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  body text NOT NULL,
  -- Looked at when the transaction ends, so that a commit can be refused.
  after_id uuid REFERENCES sample.note (id) DEFERRABLE INITIALLY DEFERRED
);
GRANT SELECT, INSERT ON sample.note TO rcm_application;
`;

const declared: Lockable[] = [
  ...tables,
  { name: 'sample.note', lockPlace: { place: 3, within: 0 } },
];

before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  pooler = await productPooler(server);
  db = database(2, (told) => void unrecorded.push(told));
});
function database(
  connections: number,
  onUnrecorded?: DatabaseOptions['onUnrecorded'],
  connectionString = pooler.url(name, 'rcm_application'),
  workLimit?: number,
): Database {
  const made = openDatabase({
    connectionString,
    tables: declared,
    connections,
    ...(onUnrecorded === undefined ? {} : { onUnrecorded }),
    ...(workLimit === undefined ? {} : { workLimit }),
  });
  opened.push(made);
  return made;
}

interface Seen {
  action: string;
  outcome: string;
  firm: string;
  session: string | null;
  practice: string | null;
  address: string | null;
  country: string | null;
  parts: number;
}
/** The events of an action, oldest first. */
const events = (action: string): Seen[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_object(
                'action', action, 'outcome', outcome, 'firm', firm_id, 'session', session_id,
                'practice', practice_id, 'address', host(source_address), 'country', country,
                'parts', part_count) ORDER BY id), '[]')
         FROM audit.event WHERE action = '${action}'`,
    ),
  ) as Seen[];
const outcomes = (action: string): string[] => events(action).map(({ outcome }) => outcome);
const notes = (body: string): number =>
  Number(server.sql(name, `SELECT count(*) FROM sample.note WHERE body = '${body}'`));
const add = (tx: ActTransaction, body: string, afterId: string | null = null): Promise<unknown[]> =>
  tx.query(
    'INSERT INTO sample.note (id, firm_id, body, after_id) VALUES (pg_catalog.uuidv7(), $1, $2, $3)',
    [tx.principal.firmId, body, afterId],
  );
/** A new action of the list, so that each case counts its own events. */
let made = 0;
const actionOf = (kind: 'change' | 'view' = 'change'): string => {
  made += 1;
  const code = `note.case_${String(made)}`;
  server.sql(name, `INSERT INTO audit.action (code, class) VALUES ('${code}', '${kind}')`);
  return code;
};
/** The error a promise is refused with. */
async function refused(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('it was not refused');
}
const origin = { sourceAddress: '203.0.113.7', country: 'US' };

test('audit: an act and its event are kept together or not at all [FR-P3-004]', async () => {
  const kept = actionOf();
  const answer = await db.act(tokenOf('adminA'), { action: kept, origin }, async (tx) => {
    await add(tx, 'kept');
    const id = await tx.audit({ practice: a1, record: { type: 'note', id: uuid('f1') } });
    assert.match(id, /^[0-9a-f-]{36}$/);
    // Not yet for anybody else: it is of this transaction.
    assert.deepEqual(events(kept), []);
    return 'done';
  });
  assert.deepEqual(answer, { opened: true, value: 'done' });
  assert.equal(notes('kept'), 1);
  assert.deepEqual(events(kept), [
    {
      action: kept,
      outcome: 'done',
      firm: firmA,
      session: people.adminA.session,
      practice: a1,
      address: '203.0.113.7',
      country: 'US',
      parts: 0,
    },
  ]);

  // The act is undone after its event was written: the event goes with it.
  const undone = actionOf();
  const failure = new Error('the work failed');
  assert.equal(
    await refused(
      db.act(tokenOf('adminA'), { action: undone }, async (tx) => {
        await add(tx, 'undone');
        await tx.audit();
        throw failure;
      }),
    ),
    failure,
  );
  assert.equal(notes('undone'), 0);
  assert.deepEqual(outcomes(undone), ['failed']);

  // The event cannot be written: the act does not happen.
  const unwritten = actionOf();
  const error = await refused(
    db.act(tokenOf('adminA'), { action: unwritten }, async (tx) => {
      await add(tx, 'unwritten');
      await tx.audit({ reasonCode: 'not_on_the_list' });
      return 'done';
    }),
  );
  assert.ok(error instanceof DatabaseError);
  assert.equal(error.kind, 'reference');
  assert.equal(notes('unwritten'), 0);
  assert.deepEqual(outcomes(unwritten), ['failed']);
  // Also when the work takes the error and goes on.
  const swallowed = actionOf();
  assert.ok(
    (await refused(
      db.act(tokenOf('adminA'), { action: swallowed }, async (tx) => {
        await add(tx, 'swallowed');
        await tx.audit({ reasonCode: 'not_on_the_list' }).catch(() => undefined);
        return 'done';
      }),
    )) instanceof DatabaseError,
  );
  assert.equal(notes('swallowed'), 0);

  // An event of an attempt that is undone is undone with it; the one after it stands.
  const attempted = actionOf();
  await db.act(tokenOf('adminA'), { action: attempted }, async (tx) => {
    await tx
      .attempt(async (inner) => {
        await inner.audit({ detail: {} });
        throw new Error('this try failed');
      })
      .catch(() => undefined);
    await tx.attempt((inner) => inner.audit({ practice: a1 }));
  });
  assert.deepEqual(
    events(attempted).map(({ outcome, practice }) => [outcome, practice]),
    [['done', a1]],
  );

  // The work has one way to an event: the function is not for its statements.
  const direct = actionOf();
  const why = await refused(
    db.act(tokenOf('adminA'), { action: direct }, async (tx) => {
      await tx.audit();
      await tx.query(`SELECT platform.audit_append('${direct}', 'done')`);
    }),
  );
  assert.match(String(why), /may not hold platform\.audit_append/);
  assert.equal(
    await refused(
      db.inScope(tokenOf('adminA'), (tx) => tx.query(`SELECT PLATFORM.Audit_Append('x', 'done')`)),
    ).then(String),
    String(why),
  );
  assert.deepEqual(outcomes(direct), ['failed']);
  // And none outside an act: the handle of `inScope` has no such call.
  await db.inScope(tokenOf('adminA'), (tx) => {
    assert.equal('audit' in tx, false);
    return Promise.resolve();
  });
});

test('audit: an act that is refused or fails leaves its event [FR-P3-040]', async () => {
  const failing = actionOf();
  const subject = { practice: a1, record: { type: 'note', id: uuid('f2') } };
  const failure = new Error('the work failed');
  const thrown = await refused(
    db.act(tokenOf('billerA'), { action: failing, origin, subject }, async (tx) => {
      await add(tx, 'failing');
      throw failure;
    }),
  );
  assert.equal(thrown, failure);
  assert.equal('unrecorded' in failure, false);
  assert.equal(notes('failing'), 0);
  assert.deepEqual(events(failing), [
    {
      action: failing,
      outcome: 'failed',
      firm: firmA,
      session: people.billerA.session,
      practice: a1,
      address: '203.0.113.7',
      country: 'US',
      parts: 0,
    },
  ]);
  // It names the record the act was about.
  assert.equal(
    server.sql(
      name,
      `SELECT r.subject_id FROM audit.event e JOIN audit.identity_record r
          ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
        WHERE e.action = '${failing}'`,
    ),
    uuid('f2'),
  );

  // Not allowed is said as such, and by nothing but the error made for it.
  const notAllowed = actionOf();
  const no = new Refused('not for this caller');
  assert.equal(
    await refused(db.act(tokenOf('billerA'), { action: notAllowed }, () => Promise.reject(no))),
    no,
  );
  assert.deepEqual(outcomes(notAllowed), ['refused']);
  const lookalike = actionOf();
  await refused(
    db.act(tokenOf('billerA'), { action: lookalike }, () =>
      Promise.reject(Object.assign(new Error('x'), { name: 'Refused' })),
    ),
  );
  assert.deepEqual(outcomes(lookalike), ['failed']);

  // A commit that the database refuses is a failure like any other.
  const atTheEnd = actionOf();
  const late = await refused(
    db.act(tokenOf('billerA'), { action: atTheEnd }, async (tx) => {
      await add(tx, 'at the end', uuid('99'));
      await tx.audit();
      return 'done';
    }),
  );
  assert.ok(late instanceof DatabaseError);
  assert.equal(notes('at the end'), 0);
  assert.deepEqual(outcomes(atTheEnd), ['failed']);

  // An act that ends well leaves no such event, and a token that opens nothing none at all.
  const well = actionOf();
  await db.act(tokenOf('billerA'), { action: well }, (tx) => tx.audit());
  assert.deepEqual(outcomes(well), ['done']);
  const nobody = actionOf();
  let ran = false;
  assert.deepEqual(
    await db.act(tokenOf('nobody'), { action: nobody }, () => {
      ran = true;
      return Promise.resolve();
    }),
    { opened: false },
  );
  assert.equal(ran, false);
  assert.deepEqual(events(nobody), []);

  // The failure cannot be recorded either: the caller still gets the error of the act,
  // with the reason beside it, and the database's owner is told.
  const before = unrecorded.length;
  const again = new Error('the work failed');
  assert.equal(
    await refused(
      db.act(tokenOf('billerA'), { action: 'note.not_on_the_list' }, () => Promise.reject(again)),
    ),
    again,
  );
  const reason = (again as { unrecorded?: unknown }).unrecorded;
  assert.ok(reason instanceof DatabaseError);
  assert.equal(reason.kind, 'reference');
  assert.deepEqual(unrecorded.slice(before), [{ action: 'note.not_on_the_list', reason }]);
});

test('audit: what was read is returned only after its event is committed [FR-P3-041]', async () => {
  server.sql(
    name,
    `INSERT INTO sample.note (id, firm_id, body) VALUES ('${uuid('f5')}', '${firmA}', 'to read')`,
  );
  const view = actionOf('view');
  const read = (tx: ActTransaction): Promise<{ id: string; body: string }[]> =>
    tx.query<{ id: string; body: string }>(
      `SELECT id::text AS id, body FROM sample.note WHERE body = 'to read'`,
    );
  const answer = await db.act(tokenOf('adminA'), { action: view }, async (tx) => {
    const rows = await read(tx);
    await tx.audit({ records: rows.map(({ id }) => ({ type: 'note', id })) });
    return rows;
  });
  assert.ok(answer.opened);
  assert.deepEqual(answer.value, [{ id: uuid('f5'), body: 'to read' }]);
  // When the caller holds the data, the event is there for everybody.
  assert.deepEqual(
    events(view).map(({ outcome, parts }) => [outcome, parts]),
    [['done', 1]],
  );

  // The event cannot be written: nothing is returned.
  const unwritten = actionOf('view');
  let leaked: unknown;
  const error = await refused(
    db
      .act(tokenOf('adminA'), { action: unwritten }, async (tx) => {
        const rows = await read(tx);
        await tx.audit({ records: rows.map(({ id }) => ({ type: 'not_a_type', id })) });
        return rows;
      })
      .then((value) => {
        leaked = value;
      }),
  );
  assert.ok(error instanceof DatabaseError);
  assert.equal(leaked, undefined);
  assert.deepEqual(outcomes(unwritten), ['failed']);

  // The event is written and cannot be kept: nothing is returned either.
  const unkept = actionOf('view');
  const late = await refused(
    db
      .act(tokenOf('adminA'), { action: unkept }, async (tx) => {
        const rows = await read(tx);
        await tx.audit();
        await add(tx, 'spoils the commit', uuid('98'));
        return rows;
      })
      .then((value) => {
        leaked = value;
      }),
  );
  assert.ok(late instanceof DatabaseError);
  assert.equal(leaked, undefined);
  assert.deepEqual(outcomes(unkept), ['failed']);
});

test('audit: an act that names no event is undone [FR-P3-001]', async () => {
  const silent = actionOf();
  const error = await refused(
    db.act(tokenOf('adminA'), { action: silent }, async (tx) => {
      await add(tx, 'silent');
      return 'done';
    }),
  );
  assert.ok(error instanceof DatabaseError);
  assert.equal(error.kind, 'defect');
  assert.equal(notes('silent'), 0);
  assert.deepEqual(outcomes(silent), ['failed']);

  // An event that was undone with its attempt is no event.
  const onlyTried = actionOf();
  assert.ok(
    (await refused(
      db.act(tokenOf('adminA'), { action: onlyTried }, async (tx) => {
        await add(tx, 'only tried');
        await tx
          .attempt(async (inner) => {
            await inner.audit();
            throw new Error('this try failed');
          })
          .catch(() => undefined);
      }),
    )) instanceof DatabaseError,
  );
  assert.equal(notes('only tried'), 0);
  assert.deepEqual(outcomes(onlyTried), ['failed']);
  // Nor one inside an attempt inside an undone attempt.
  const nested = actionOf();
  await refused(
    db.act(tokenOf('adminA'), { action: nested }, async (tx) => {
      await tx
        .attempt(async (outer) => {
          await outer.attempt((inner) => inner.audit());
          throw new Error('the outer try failed');
        })
        .catch(() => undefined);
    }),
  );
  assert.deepEqual(outcomes(nested), ['failed']);

  // With one event it is kept: in an attempt that stands, too.
  const spoken = actionOf();
  await db.act(tokenOf('adminA'), { action: spoken }, async (tx) => {
    await add(tx, 'spoken');
    await tx.attempt((outer) => outer.attempt((inner) => inner.audit()));
  });
  assert.equal(notes('spoken'), 1);
  assert.deepEqual(outcomes(spoken), ['done']);
});

test('audit: the session of an event is the one that opened the scope [ADR-002]', async () => {
  const action = actionOf();
  for (const who of ['adminA', 'billerA', 'adminB'] satisfies Person[]) {
    await db.act(tokenOf(who), { action }, (tx) => tx.audit());
    await refused(db.act(tokenOf(who), { action }, () => Promise.reject(new Error('failed'))));
  }
  assert.deepEqual(
    events(action).map(({ outcome, firm, session }) => [outcome, firm, session]),
    (['adminA', 'billerA', 'adminB'] satisfies Person[]).flatMap((who) => [
      ['done', people[who].firm, people[who].session],
      ['failed', people[who].firm, people[who].session],
    ]),
  );
  // Each actor under its own identifier, and nothing of the caller's saying: an event has
  // no field for the firm, the actor, the session or the outcome.
  assert.equal(
    server.sql(
      name,
      `SELECT count(DISTINCT actor_identifier) FROM audit.event WHERE action = '${action}'`,
    ),
    '3',
  );
  const sneaked = actionOf();
  await db.act(tokenOf('adminA'), { action: sneaked }, (tx) =>
    tx.audit({
      firm: firmB,
      session: people.adminB.session,
      outcome: 'refused',
      action: 'note.add',
    } as object),
  );
  assert.deepEqual(
    events(sneaked).map(({ outcome, firm, session }) => [outcome, firm, session]),
    [['done', firmA, people.adminA.session]],
  );
  assert.deepEqual(events('note.add'), []);
});

test('audit: two acts on one new subject both end, each in its short transaction [FR-P3-039]', async () => {
  const action = actionOf();
  const subject = { practice: a1, record: { type: 'note', id: uuid('f7') } };
  await Promise.all(
    (['adminA', 'billerA'] satisfies Person[]).map((who) =>
      db.act(tokenOf(who), { action }, async (tx) => {
        await add(tx, `by ${who}`);
        await tx.audit(subject);
      }),
    ),
  );
  assert.deepEqual(outcomes(action), ['done', 'done']);
  assert.equal(
    server.sql(
      name,
      `SELECT count(DISTINCT record_identifier) FROM audit.event WHERE action = '${action}'`,
    ),
    '1',
  );
});

/** The one event of an action with its columns, its subjects by the keys they stand for. */
const whole = (action: string): unknown =>
  JSON.parse(
    server.sql(
      name,
      `WITH subject AS (SELECT internal_identifier AS known, subject_type || ' ' || subject_id AS stands_for
                          FROM audit.identity_record WHERE firm_id = '${firmA}')
       SELECT json_build_object(
                'practice', (SELECT stands_for FROM subject WHERE known = e.practice_identifier),
                'actor', (SELECT stands_for FROM subject WHERE known = e.actor_identifier),
                'type', record_type,
                'record', (SELECT stands_for FROM subject WHERE known = e.record_identifier),
                'patient', (SELECT stands_for FROM subject WHERE known = e.patient_identifier),
                'page', page_number, 'before', record_version_before, 'after', record_version_after,
                'hash', encode(content_hash, 'hex'),
                'second', (SELECT stands_for FROM subject WHERE known = e.second_person_identifier),
                'reason', reason_code, 'count', record_count, 'detail', detail,
                'address', host(source_address), 'country', country,
                'parts', (SELECT json_agg(json_build_array(record_type,
                                   (SELECT stands_for FROM subject WHERE known = r.record_identifier),
                                   (SELECT stands_for FROM subject WHERE known = r.patient_identifier),
                                   practice_id) ORDER BY position)
                            FROM audit.event_record r WHERE r.event_id = e.id))
         FROM audit.event e WHERE action = '${action}'`,
    ),
  );

test('audit: an event holds each value under its own name, and with none it is of the action alone [FR-P3-004]', async () => {
  const [note, patient, other, otherPatient] = [uuid('10'), uuid('11'), uuid('12'), uuid('13')];
  const full = actionOf();
  server.sql(
    name,
    `UPDATE audit.action SET detail_keys = '{count,of,said,none,list}' WHERE code = '${full}'`,
  );
  // A part of a longer piece of memory: only its own 32 bytes are the hash.
  const contentHash = new Uint8Array(40).fill(171).subarray(4, 36);
  const event: AuditEvent = {
    practice: a1,
    record: { type: 'note', id: note, patient },
    pageNumber: 3,
    records: [
      { type: 'note', id: other },
      // A field a record of the list does not have is not passed on.
      Object.assign({ type: 'patient', id: otherPatient }, { name: 'not passed on' }),
      { type: 'note', id: note, patient, practice: a1 },
    ],
    versionBefore: 4,
    versionAfter: 5,
    contentHash,
    secondPerson: people.billerA.account,
    reasonCode: 'invented_reason',
    recordCount: 6,
    detail: { count: 7, of: true, said: 'a_word', none: null, list: [8, 'b', false, null] },
  };
  await db.act(tokenOf('adminA'), { action: full, origin }, (tx) => tx.audit(event));
  assert.deepEqual(whole(full), {
    practice: `practice ${a1}`,
    actor: `account ${people.adminA.account}`,
    type: 'note',
    record: `note ${note}`,
    patient: `patient ${patient}`,
    page: 3,
    before: 4,
    after: 5,
    hash: 'ab'.repeat(32),
    second: `account ${people.billerA.account}`,
    reason: 'invented_reason',
    count: 6,
    detail: { count: 7, of: true, said: 'a_word', none: null, list: [8, 'b', false, null] },
    address: '203.0.113.7',
    country: 'US',
    parts: [
      ['note', `note ${other}`, null, null],
      ['patient', `patient ${otherPatient}`, null, a1],
      ['note', `note ${note}`, `patient ${patient}`, a1],
    ],
  });

  const alone = actionOf();
  await db.act(tokenOf('adminA'), { action: alone }, (tx) => tx.audit());
  assert.deepEqual(whole(alone), {
    ...Object.fromEntries(Object.keys(whole(full) as object).map((key) => [key, null])),
    actor: `account ${people.adminA.account}`,
  });
});

test('audit: an event with a value that is refused fails its act [FR-P3-004]', async () => {
  const wrong: Record<string, AuditEvent> = {
    'hash of 31 bytes': { contentHash: new Uint8Array(31) },
    'value in a value': { detail: { count: { of: 1 } as unknown as number } },
    'unknown type': { record: { type: 'not_a_type', id: uuid('14') } },
    'practice of another firm': { practice: b1 },
    'no identifier': { record: { type: 'note', id: 'not an identifier' } },
    // This one fails before anything is sent.
    'no value of its kind': { detail: { count: 1n as unknown as number } },
  };
  for (const [said, event] of Object.entries(wrong)) {
    for (const isTaken of [false, true]) {
      const action = actionOf();
      server.sql(name, `UPDATE audit.action SET detail_keys = '{count}' WHERE code = '${action}'`);
      const body = `${said} ${String(isTaken)}`;
      await refused(
        db.act(tokenOf('adminA'), { action }, async (tx) => {
          await add(tx, body);
          // Another event stands, and the work may take the error: the act fails all the same.
          await tx.audit();
          await tx.audit(event).catch((error: unknown) => {
            if (!isTaken) throw error;
          });
        }),
      );
      assert.equal(notes(body), 0, body);
      assert.deepEqual(outcomes(action), ['failed'], body);
    }
    // In an attempt whose work takes the error, the attempt alone is undone.
    const attempted = actionOf();
    await db.act(tokenOf('adminA'), { action: attempted }, async (tx) => {
      const error = await refused(
        tx.attempt(async (inner) => {
          await inner.audit();
          await inner.audit(event).catch(() => undefined);
        }),
      );
      assert.ok(error instanceof DatabaseError, said);
      await tx.audit({ practice: a1 });
    });
    assert.deepEqual(
      events(attempted).map(({ outcome, practice }) => [outcome, practice]),
      [['done', a1]],
      said,
    );
  }
});

test('audit: a value that would be written as another is refused before it is sent [FR-P3-004]', async () => {
  const id = uuid('18');
  const wrong: Record<string, object> = {
    'not a number': { detail: { count: Number.NaN } },
    'no end': { detail: { count: -Infinity } },
    'no value': { detail: { count: undefined } },
    'no value in a list': { detail: { count: [1, undefined] } },
    'a hole in a list': { detail: { count: new Array(1) } },
    'no number in a list': { detail: { count: [1, Number.NaN] } },
    'a day': { detail: { count: new Date(0) } },
    'a record without its key': { records: [{ type: 'note', id: undefined }] },
    'a record without its type': { records: [{ type: undefined, id }] },
  };
  for (const [said, event] of Object.entries(wrong)) {
    const action = actionOf();
    server.sql(name, `UPDATE audit.action SET detail_keys = '{count}' WHERE code = '${action}'`);
    let ofEvent: unknown;
    const error = await refused(
      db.act(tokenOf('adminA'), { action }, async (tx) => {
        await add(tx, said);
        await tx.audit();
        ofEvent = await refused(tx.audit(event));
        // Nothing was sent: the transaction still answers.
        await tx.query('SELECT 1');
        throw ofEvent;
      }),
    );
    assert.equal(error, ofEvent, said);
    assert.match(String(error), /^Error: a (?:further value|record) of an event /, said);
    assert.equal(notes(said), 0, said);
    assert.deepEqual(outcomes(action), ['failed'], said);
  }
});

test('audit: a handle writes one event at a time, and none when it is over [FR-P3-004]', async () => {
  const beside = actionOf();
  await db.act(tokenOf('adminA'), { action: beside }, async (tx) => {
    const running = tx.query('SELECT 1 AS one');
    assert.match(String(await refused(tx.audit())), /one call at a time/);
    assert.deepEqual(await running, [{ one: 1 }]);
    const writing = tx.audit();
    assert.match(String(await refused(tx.query('SELECT 1'))), /one call at a time/);
    await writing;
    await tx.attempt(async () => {
      assert.match(String(await refused(tx.audit())), /an attempt is open on this handle/);
    });
  });
  assert.deepEqual(outcomes(beside), ['done']);

  // Kept after the act, or after the attempt: nothing is written.
  const kept = actionOf();
  let outside: ActTransaction | undefined;
  await db.act(tokenOf('adminA'), { action: kept }, async (tx) => {
    outside = tx;
    let inside: ActTransaction | undefined;
    await tx.attempt((inner) => {
      inside = inner;
      return Promise.resolve();
    });
    assert.ok(inside);
    assert.match(String(await refused(inside.audit())), /the attempt of this handle is over/);
    await tx.audit();
  });
  assert.ok(outside);
  assert.match(String(await refused(outside.audit())), /the transaction of this handle is over/);
  assert.deepEqual(outcomes(kept), ['done']);

  // The work ends while its event is on the way: it did not wait for it, so it fails.
  const early = actionOf();
  const error = await refused(
    db.act(tokenOf('adminA'), { action: early }, async (tx) => {
      await tx.audit();
      void tx.audit().catch(() => undefined);
    }),
  );
  assert.match(String(error), /the work ended while/);
  assert.deepEqual(outcomes(early), ['failed']);
});

test('audit: several events of one act are all kept, in their order [FR-P3-004]', async () => {
  const action = actionOf();
  const answer = await db.act(tokenOf('adminA'), { action }, async (tx) => {
    const ids = [await tx.audit({ pageNumber: 1 })];
    await tx.attempt(async (inner) => {
      ids.push(await inner.audit({ pageNumber: 2 }), await inner.audit({ pageNumber: 3 }));
    });
    return [...ids, await tx.audit({ pageNumber: 4 })];
  });
  assert.ok(answer.opened);
  assert.deepEqual(
    server
      .sql(
        name,
        `SELECT page_number || ' ' || id FROM audit.event WHERE action = '${action}' ORDER BY id`,
      )
      .trim()
      .split('\n'),
    answer.value.map((id, index) => `${String(index + 1)} ${id}`),
  );
});

test(
  'audit: with a pool of one connection a failure is still recorded [FR-P3-040]',
  { timeout: 20_000 },
  async () => {
    for (const on of [database(1), db]) {
      // New to the firm, and named by the act that fails: until its transaction has ended
      // nobody else can name it.
      const subject = { practice: a1, record: { type: 'note', id: randomUUID() } };
      const failure = new Error('the work failed');
      const works: Record<string, (tx: ActTransaction) => Promise<unknown>> = {
        throws: async (tx) => {
          await tx.audit(subject);
          throw failure;
        },
        'commit refused': async (tx) => {
          await add(tx, 'of one connection', uuid('97'));
          await tx.audit(subject);
        },
        'no event': (tx) => add(tx, 'of one connection'),
        'connection lost': async (tx) => {
          const [backend] = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          server.sql(name, `SELECT pg_terminate_backend(${String(backend?.pid)})`);
          await tx.audit(subject);
        },
      };
      for (const [said, work] of Object.entries(works)) {
        const action = actionOf();
        const error = await refused(on.act(tokenOf('adminA'), { action, subject }, work));
        assert.ok(error instanceof Error, said);
        assert.equal('unrecorded' in error, false, said);
        assert.deepEqual(outcomes(action), ['failed'], said);
      }
      // The connection serves on.
      const action = actionOf();
      await on.act(tokenOf('adminA'), { action }, (tx) => tx.audit());
      assert.deepEqual(outcomes(action), ['done']);
      assert.equal(notes('of one connection'), 0);
    }
  },
);

test('audit: when the session ends while the work runs, the error of the work is thrown with the reason [FR-P3-040]', async () => {
  const action = actionOf();
  const before = unrecorded.length;
  const failure = new Refused('not for this caller');
  const thrown = await refused(
    db.act(tokenOf('leaverA'), { action }, () => {
      server.sql(
        name,
        `UPDATE identity.session SET state = 'ended', ended_at = clock_timestamp(), end_cause = 'signed_out'
          WHERE id = '${people.leaverA.session}'`,
      );
      return Promise.reject(failure);
    }),
  );
  assert.equal(thrown, failure);
  const reason = (failure as { unrecorded?: unknown }).unrecorded;
  assert.match(String(reason), /the token opens nothing any more/);
  assert.deepEqual(unrecorded.slice(before), [{ action, reason }]);
  assert.deepEqual(events(action), []);
});

test('audit: whatever the work throws is thrown on as it is [FR-P3-040]', async () => {
  // No object: nothing can be put beside it, so only the owner of the database is told.
  for (const thrown of ['a text', undefined, null, 7]) {
    const action = actionOf();
    const work = (): Promise<never> =>
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case itself
      Promise.reject(thrown);
    assert.equal(await refused(db.act(tokenOf('adminA'), { action }, work)), thrown);
    assert.deepEqual(outcomes(action), ['failed']);
    const before = unrecorded.length;
    assert.equal(
      await refused(db.act(tokenOf('adminA'), { action: 'note.not_on_the_list' }, work)),
      thrown,
    );
    assert.equal(unrecorded.length, before + 1);
  }
  // An error that takes no property stays the error that is thrown.
  const frozen = Object.freeze(new Error('the work failed'));
  assert.equal(
    await refused(
      db.act(tokenOf('adminA'), { action: 'note.not_on_the_list' }, () => Promise.reject(frozen)),
    ),
    frozen,
  );
  // A work that throws before it returns a promise is a work that threw.
  const atOnce = actionOf();
  const now = new Refused('at once');
  assert.equal(
    await refused(
      db.act(tokenOf('adminA'), { action: atOnce }, () => {
        throw now;
      }),
    ),
    now,
  );
  assert.deepEqual(outcomes(atOnce), ['refused']);
  // A refusal inside an attempt that the work does not take is a refusal of the act.
  const inside = actionOf();
  await refused(
    db.act(tokenOf('adminA'), { action: inside }, (tx) => tx.attempt(() => Promise.reject(now))),
  );
  assert.deepEqual(outcomes(inside), ['refused']);
});

test('audit: an onUnrecorded that fails does not hide the error of the work [FR-P3-040]', async () => {
  const fails: NonNullable<DatabaseOptions['onUnrecorded']>[] = [
    () => {
      throw new Error('of onUnrecorded');
    },
    () => Promise.reject(new Error('of onUnrecorded, later')),
  ];
  // Without one, nothing is told and nothing else changes.
  for (const onUnrecorded of [...fails, undefined]) {
    const failure = new Error('the work failed');
    assert.equal(
      await refused(
        database(1, onUnrecorded).act(tokenOf('adminA'), { action: 'note.not_on_the_list' }, () =>
          Promise.reject(failure),
        ),
      ),
      failure,
    );
    assert.ok((failure as { unrecorded?: unknown }).unrecorded instanceof DatabaseError);
  }
});

test('audit: a refusal about something outside the scope is recorded without it [FR-P3-040]', async () => {
  const action = actionOf();
  const outside = { practice: b1, record: { type: 'note', id: uuid('15') } };
  const no = new Refused('not a practice of this caller');
  assert.equal(
    await refused(
      db.act(tokenOf('adminA'), { action, origin, subject: outside }, () => Promise.reject(no)),
    ),
    no,
  );
  assert.equal('unrecorded' in no, false);
  assert.deepEqual(events(action), [
    {
      action,
      outcome: 'refused',
      firm: firmA,
      session: people.adminA.session,
      practice: null,
      address: '203.0.113.7',
      country: 'US',
      parts: 0,
    },
  ]);
  assert.equal(
    server.sql(
      name,
      `SELECT count(*) FROM audit.identity_record WHERE subject_id IN ('${b1}', '${uuid('15')}')`,
    ),
    '0',
  );

  // Only for that reason: a subject that is wrong in another way is a mistake to be told.
  const mistaken = actionOf();
  const failure = new Error('the work failed');
  await refused(
    db.act(
      tokenOf('adminA'),
      { action: mistaken, subject: { record: { type: 'not_a_type', id: uuid('15') } } },
      () => Promise.reject(failure),
    ),
  );
  assert.equal(
    ((failure as { unrecorded?: unknown }).unrecorded as DatabaseError).kind,
    'reference',
  );
  assert.deepEqual(events(mistaken), []);

  // Of a subject the practice and the record are named, whatever else it carries.
  const more = actionOf();
  const carrying: AuditEvent = { practice: a1, pageNumber: 9, reasonCode: 'not_on_the_list' };
  await refused(
    db.act(tokenOf('adminA'), { action: more, subject: carrying }, () => Promise.reject(failure)),
  );
  assert.deepEqual(
    events(more).map(({ outcome, practice }) => [outcome, practice]),
    [['failed', a1]],
  );
});

test('audit: a record that lacks its practice is a mistake to be told, and no event is written without it [FR-P3-040, LD-220]', async () => {
  const no = new Refused('not for this caller');
  const about = (action: string, type: string): Promise<unknown> =>
    refused(
      db.act(tokenOf('adminA'), { action, subject: { record: { type, id: uuid('16') } } }, () =>
        Promise.reject(no),
      ),
    );
  // A document of the firm itself has no practice.
  const ofFirm = actionOf();
  assert.equal(await about(ofFirm, 'part'), no);
  assert.equal('unrecorded' in no, false);
  assert.deepEqual(
    server.sql(
      name,
      `SELECT concat_ws(' ', e.outcome, coalesce(e.practice_id::text, 'none'), e.record_type, r.subject_id)
         FROM audit.event e JOIN audit.identity_record r
           ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
        WHERE e.action = '${ofFirm}'`,
    ),
    `refused none part ${uuid('16')}`,
  );
  // An upload always has one.
  const mistaken = actionOf();
  assert.equal(await about(mistaken, 'upload'), no);
  assert.equal(((no as { unrecorded?: unknown }).unrecorded as DatabaseError).kind, 'check');
  assert.deepEqual(events(mistaken), []);
});

test('audit: an act that names another session is refused by the database, and nothing of it is written [FR-P3-004, ADR-002, LD-214]', async (t) => {
  // A careless function with the rights of its caller, as a statement of the work can reach it.
  server.sql(
    name,
    `CREATE FUNCTION sample.careless_event(action text, session uuid) RETURNS uuid LANGUAGE sql
       RETURN platform.audit_append(action => action, outcome => 'done', session => session);
     GRANT EXECUTE ON FUNCTION sample.careless_event(text, uuid) TO rcm_application`,
  );
  t.after(() => server.sql(name, 'DROP FUNCTION sample.careless_event(text, uuid)'));
  const careless = 'SELECT sample.careless_event($1, $2)';
  const second = randomUUID();
  server.sql(
    name,
    `INSERT INTO identity.session
       (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${second}', '${firmA}', '${people.adminA.account}', sha256('${second}'),
             clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
  );
  for (const [what, foreign] of [
    ['another of the same person', second],
    ['one of another person', people.billerA.session],
    ['one of another firm', people.adminB.session],
    ['one that is nowhere', randomUUID()],
    ['none', null],
  ] as const) {
    const action = actionOf();
    const why = await refused(
      db.act(tokenOf('adminA'), { action }, async (tx) => {
        await tx.audit();
        await tx.query(careless, [action, foreign]);
      }),
    );
    assert.ok(why instanceof DatabaseError && why.kind === 'denied', what);
    // The act is undone, and the event that it failed is of the request's own session.
    assert.deepEqual(
      events(action).map(({ outcome, session }) => [outcome, session]),
      [['failed', people.adminA.session]],
      what,
    );
  }
  // The control: with its own the same statement writes.
  const action = actionOf();
  await db.act(tokenOf('adminA'), { action }, async (tx) => {
    await tx.query(careless, [action, people.adminA.session]);
    await tx.audit();
  });
  assert.deepEqual(outcomes(action), ['done', 'done']);
});

test('audit: the work cannot change whose event it is, nor of what [ADR-002]', async () => {
  const [action, other] = [actionOf(), actionOf()];
  const made = () => ({
    action,
    origin: { ...origin },
    subject: { practice: a1, record: { type: 'note', id: uuid('16') } },
  });
  /** The work holds what the caller gave, and what the transaction shows of its opener. */
  const change = (tx: ActTransaction, act: ReturnType<typeof made>): void => {
    tx.principal.sessionId = people.adminB.session;
    act.action = other;
    act.origin.sourceAddress = '198.51.100.9';
    act.origin.country = 'CA';
    act.subject.practice = b1;
    act.subject.record.id = uuid('17');
  };
  const failing = made();
  await refused(
    db.act(tokenOf('leaverB'), failing, (tx) => {
      change(tx, failing);
      throw new Error('the work failed');
    }),
  );
  // That firm does not hold the practice given, so its event names none.
  const ofOther = { firm: firmB, session: people.leaverB.session, practice: null };
  const said = { action, address: '203.0.113.7', country: 'US', parts: 0 };
  assert.deepEqual(events(action), [{ ...said, ...ofOther, outcome: 'failed' }]);

  const again = made();
  await refused(
    db.act(tokenOf('adminA'), again, async (tx) => {
      change(tx, again);
      await tx.audit();
      throw new Error('the work failed');
    }),
  );
  const ofAdmin = { firm: firmA, session: people.adminA.session, practice: a1 };
  assert.deepEqual(events(action).slice(1), [{ ...said, ...ofAdmin, outcome: 'failed' }]);
  assert.equal(
    server.sql(
      name,
      `SELECT r.subject_id FROM audit.event e JOIN audit.identity_record r
          ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
        WHERE e.action = '${action}'`,
    ),
    uuid('16'),
  );

  // Nor in the event of an act that is kept.
  const kept = made();
  await db.act(tokenOf('adminA'), kept, async (tx) => {
    change(tx, kept);
    await tx.attempt((inner) => inner.audit());
  });
  assert.deepEqual(events(action).slice(2), [
    { ...said, ...ofAdmin, practice: null, outcome: 'done' },
  ]);
  assert.deepEqual(events(other), []);
});

/**
 * Stands between the pool and the pooler, and ends the connection at the next COMMIT:
 * before it is passed on, or when its answer came, which is then not passed on.
 */
async function lossy(): Promise<{ url: string; lose: (at: 'before' | 'after') => void }> {
  const url = new URL(pooler.url(name, 'rcm_application'));
  const [host, port] = [url.hostname, Number(url.port)];
  let losing: 'before' | 'after' | null = null;
  const between = createServer((near) => {
    const far = connect(port, host);
    let isAwaited = false;
    const cut = (): void => {
      losing = null;
      near.destroy();
      far.destroy();
    };
    near.on('data', (sent) => {
      const isCommit = sent.includes('COMMIT');
      if (isCommit && losing === 'before') {
        cut();
        return;
      }
      isAwaited ||= isCommit && losing === 'after';
      far.write(sent);
    });
    far.on('data', (answer) => {
      if (!isAwaited) near.write(answer);
      else if (answer.includes('COMMIT')) cut();
    });
    for (const [one, other] of [
      [near, far],
      [far, near],
    ] as const) {
      one.on('error', () => other.destroy());
      one.on('close', () => other.destroy());
    }
  });
  await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
  between.unref();
  const address = between.address();
  assert.ok(address !== null && typeof address === 'object');
  url.port = String(address.port);
  return { url: url.href, lose: (at) => (losing = at) };
}

test('audit: a commit that was not answered is unknown, not failed [FR-P3-040]', async () => {
  const told: { action: string; reason: unknown }[] = [];
  const between = await lossy();
  const on = database(1, (what) => void told.push(what), between.url);
  for (const [at, kept] of [
    // The server kept the act; the word of it was lost.
    ['after', { rows: 1, outcomes: ['done'] }],
    // The server never heard of the commit. From here both look the same.
    ['before', { rows: 0, outcomes: [] }],
  ] as const) {
    const action = actionOf();
    const body = `lost ${at}`;
    const error = await refused(
      on.act(tokenOf('adminA'), { action }, async (tx) => {
        await add(tx, body);
        await tx.audit();
        between.lose(at);
        return 'done';
      }),
    );
    assert.ok(error instanceof DatabaseError, at);
    assert.equal(error.kind, 'gone', at);
    assert.deepEqual(
      Object.entries(error).filter(([key]) => key === 'outcome' || key === 'unrecorded'),
      [['outcome', 'unknown']],
      at,
    );
    assert.equal(notes(body), kept.rows, at);
    assert.deepEqual(outcomes(action), kept.outcomes, at);
    assert.deepEqual(told.splice(0), [{ action, reason: error }], at);
    // The pool serves on.
    const next = actionOf();
    await on.act(tokenOf('adminA'), { action: next }, (tx) => tx.audit());
    assert.deepEqual(outcomes(next), ['done'], at);
  }

  // Outside an act there is no event to be in doubt about.
  const plain = await refused(
    on.inScope(tokenOf('adminA'), () => {
      between.lose('after');
      return Promise.resolve();
    }),
  );
  assert.ok(plain instanceof DatabaseError);
  assert.equal('outcome' in plain, false);

  // Known to be lost before the commit was sent: the act did not happen.
  const earlier = actionOf();
  const known = await refused(
    db.act(tokenOf('adminA'), { action: earlier }, async (tx) => {
      const [backend] = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await tx.audit();
      server.sql(name, `SELECT pg_terminate_backend(${String(backend?.pid)})`);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }),
  );
  assert.ok(known instanceof DatabaseError);
  assert.equal('outcome' in known, false);
  assert.deepEqual(outcomes(earlier), ['failed']);

  // The word is that of this act's commit alone: an error that says it is still a failure.
  const claimed = actionOf();
  await refused(
    db.act(tokenOf('adminA'), { action: claimed }, () =>
      Promise.reject(Object.assign(new DatabaseError('gone'), { outcome: 'unknown' })),
    ),
  );
  assert.deepEqual(outcomes(claimed), ['failed']);
  assert.deepEqual(told, []);
});

test('audit: an act that never began leaves no event [FR-P3-040]', async () => {
  // Its scope was not opened: nobody is known whose event it would be.
  const told: unknown[] = [];
  const one = database(1, (what) => void told.push(what));
  const action = actionOf();
  let ran = false;
  const work = (): Promise<void> => {
    ran = true;
    return Promise.resolve();
  };
  let free = (): void => undefined;
  const held = one.inScope(
    tokenOf('adminA'),
    () =>
      new Promise<void>((resolve) => {
        free = resolve;
      }),
  );
  const busy = await refused(one.act(tokenOf('adminA'), { action }, work));
  free();
  await held;
  assert.ok(busy instanceof DatabaseError);
  assert.equal(busy.kind, 'busy');
  assert.equal('unrecorded' in busy, false);
  await one.end();
  assert.match(
    String(await refused(one.act(tokenOf('adminA'), { action }, work))),
    /this database was ended/,
  );
  assert.equal(ran, false);
  assert.deepEqual(told, []);
  assert.deepEqual(events(action), []);
});

test(
  'audit: an act that never settles is undone at its limit and leaves one event that it failed [FR-P3-040] [NFR-RES-01]',
  { timeout: 20_000 },
  async (t) => {
    const untaken: unknown[] = [];
    const take = (reason: unknown): void => void untaken.push(reason);
    process.on('unhandledRejection', take);
    t.after(() => process.off('unhandledRejection', take));
    const told: unknown[] = [];
    const limit = 300;
    // One connection: the event needs a second one, in the place of the first.
    const one = database(1, (what) => void told.push(what), undefined, limit);
    for (const late of ['resolves', 'rejects'] as const) {
      const action = actionOf();
      const body = `an act that hangs, ${late}`;
      const record = { type: 'note', id: randomUUID() };
      const gate = Promise.withResolvers<undefined>();
      t.after(() => {
        gate.resolve(undefined);
      });
      const ended = Promise.withResolvers<undefined>();
      const afterwards: unknown[] = [];
      let pid = 0;
      const started = performance.now();
      const error = await refused(
        one.act(tokenOf('adminA'), { action, origin, subject: { record } }, async (tx) => {
          pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]?.pid ?? 0;
          await add(tx, body);
          // Its own event names the same record, which is held until the transaction ends.
          await tx.audit({ record });
          await gate.promise;
          afterwards.push(await refused(tx.audit()), await refused(add(tx, body)));
          ended.resolve(undefined);
          if (late === 'rejects') throw new Error('too late');
          return 'too late';
        }),
      );
      const took = performance.now() - started;
      assert.ok(error instanceof DatabaseError, late);
      assert.equal(error.kind, 'timeout', late);
      assert.ok(took >= limit - 10 && took < 5000, `${late}: it took ${String(took)} ms`);
      // Nothing is in doubt: no commit was sent.
      assert.equal('outcome' in error, false, late);
      assert.equal('unrecorded' in error, false, late);
      assert.deepEqual(outcomes(action), ['failed'], late);

      gate.resolve(undefined);
      await ended.promise;
      for (const refusal of afterwards) {
        assert.match(String(refusal), /the transaction of this handle is over/, late);
      }
      const until = Date.now() + 5000;
      const isThere = (): boolean =>
        server.sql(name, `SELECT 1 FROM pg_stat_activity WHERE pid = ${String(pid)}`) !== '';
      while (isThere()) {
        assert.ok(Date.now() < until, 'the server still holds the connection');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(notes(body), 0, late);
      assert.deepEqual(outcomes(action), ['failed'], late);
    }
    // The pool serves on.
    const next = actionOf();
    await one.act(tokenOf('adminA'), { action: next }, (tx) => tx.audit());
    assert.deepEqual(outcomes(next), ['done']);
    assert.deepEqual([told, untaken], [[], []]);
  },
);

test(
  'audit: an act that hangs while its database is ended says that its event is missing [FR-P3-040]',
  { timeout: 20_000 },
  async (t) => {
    const told: { action: string; reason: unknown }[] = [];
    const one = database(1, (what) => void told.push(what), undefined, 300);
    const action = actionOf();
    const begun = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    t.after(() => {
      gate.resolve(undefined);
    });
    const hung = refused(
      one.act(tokenOf('adminA'), { action }, () => {
        begun.resolve(undefined);
        return gate.promise;
      }),
    );
    await begun.promise;
    await one.end();
    const error = await hung;
    assert.ok(error instanceof DatabaseError);
    assert.equal(error.kind, 'timeout');
    const { unrecorded: reason } = error as { unrecorded?: unknown };
    assert.match(String(reason), /this database was ended/);
    assert.deepEqual(told, [{ action, reason }]);
    assert.deepEqual(outcomes(action), []);
  },
);
