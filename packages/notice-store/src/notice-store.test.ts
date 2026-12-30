import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { inspect } from 'node:util';
import { DatabaseError, openDatabase, type ActTransaction, type Database } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import {
  productPooler,
  releasedDatabase,
  tables,
  type Person,
  type Released,
} from '@rcm/test-product';
import { raiseNotice, type Raised } from './index.ts';

const server = startServer();
let released: Released;
let db: Database;
let firm: string;
let practice: string;
let [by, other, user]: Person[] = [];
before(async () => {
  released = await releasedDatabase(server);
  sql(`INSERT INTO audit.action (code, class, detail_keys) VALUES ('sample.done', 'change', '{}')`);
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(released.database, 'rcm_application'),
    tables,
    connections: 3,
  });
  const made = released.firm('active');
  firm = made.id;
  practice = made.practices[0] ?? '';
  [by, other] = [1, 2].map(() => released.person(firm, ['firm_administrator'], 'every'));
  user = released.person(firm, [], []);
});
after(async () => {
  await db.end();
  server.stop();
});
const sql = (text: string): string => server.sql(released.database, text);

/** An act of the first administrator, whose event is `event`. */
async function acted<T>(work: (tx: ActTransaction, event: string) => Promise<T>): Promise<T> {
  const answer = await db.act(by?.token ?? '', { action: 'sample.done' }, async (tx) =>
    work(tx, await tx.audit()),
  );
  assert.ok(answer.opened);
  return answer.value;
}
const of = (event: string): string =>
  sql(
    `SELECT concat_ws('|', n.kind_code, n.practice_id, n.subject_type, n.subject_id, n.event_count, n.event_date,
              (SELECT string_agg(d.account_id::text, ',' ORDER BY d.account_id) FROM notice.delivery AS d
                WHERE d.notification_id = n.id))
       FROM notice.notification AS n WHERE n.source_key = '${event}'`,
  );
const readers = (...whom: (Person | undefined)[]): string =>
  whom
    .map((one) => one?.account)
    .sort()
    .join(',');
const about = (event: string, more: Partial<Raised> = {}): Raised => ({
  kind: 'NT-09',
  subject: { type: 'account', id: user?.account ?? '' },
  event,
  ...more,
});

test('notice store: a notice of an act is kept with it, on the date of the firm, for whom its kind tells [FR-P5-005, FR-P5-004, LD-224]', async () => {
  for (const zone of ['Pacific/Honolulu', 'America/New_York']) {
    sql(`UPDATE identity.firm SET time_zone = '${zone}' WHERE id = '${firm}'`);
    const day = (): string => sql(`SELECT (now() AT TIME ZONE '${zone}')::date`);
    const before = day();
    const event = await acted(async (tx, id) => {
      await raiseNotice(tx, about(id));
      return id;
    });
    const wanted = (date: string): string =>
      `NT-09|account|${String(user?.account)}|1|${date}|${readers(user, other)}`;
    assert.ok([wanted(before), wanted(day())].includes(of(event)), of(event));
  }
  const event = await acted(async (tx, id) => {
    await raiseNotice(tx, about(id, { practice, count: 4 }));
    return id;
  });
  assert.match(of(event), new RegExp(`^NT-09\\|${practice}\\|account\\|[0-9a-f-]+\\|4\\|`));
});

test('notice store: an act that fails after its notice leaves none, and a notice that is refused fails the act [FR-P5-005, LD-224]', async () => {
  const events: string[] = [];
  await assert.rejects(
    acted(async (tx, id) => {
      events.push(id);
      await raiseNotice(tx, about(id));
      throw new Error('invented');
    }),
    /invented/,
  );
  for (const wrong of [{ kind: 'NT-10' }, { practice: randomUUID() }] as const) {
    await assert.rejects(
      acted(async (tx, id) => {
        events.push(id);
        // Even whoever hides the error keeps nothing of the act.
        await raiseNotice(tx, about(id, wrong)).catch(() => undefined);
      }),
    );
  }
  assert.equal(events.length, 3);
  for (const event of events) {
    assert.equal(of(event), '');
    assert.equal(
      sql(`SELECT count(*) FROM audit.event WHERE id = '${event}' AND outcome = 'done'`),
      '0',
    );
  }
});

test('notice store: what is refused says neither whom nor what the notice was about [SR-P5-09]', async () => {
  const subject = { type: 'account', id: randomUUID() };
  let event = '';
  await assert.rejects(
    acted((tx, id) => {
      event = id;
      return raiseNotice(tx, about(id, { kind: 'NT-10', subject }));
    }),
    (error: unknown) => {
      assert.ok(error instanceof DatabaseError);
      assert.equal(error.constraint, 'notice_not_ready');
      const shown = inspect(error, { depth: 9, showHidden: true });
      assert.ok(!shown.includes(subject.id) && !shown.includes(event));
      return true;
    },
  );
});

test('notice store: the statement asks the database for the date of the firm, and says nobody who is told [FR-P5-004, SR-P5-08]', async () => {
  const sent: unknown[] = [];
  const query = <Row>(text: string, values?: readonly unknown[]): Promise<Row[]> => {
    sent.push([text, values]);
    return Promise.resolve([]);
  };
  await raiseNotice(
    { query },
    { kind: 'NT-04', subject: { type: 'account', id: 'whom' }, event: 'which' },
  );
  // The date of the server can be another one, and is so for some hours of each day.
  assert.deepEqual(sent, [
    [
      'SELECT platform.notice_raise($1, $2, $3, $4, $5, platform.firm_today(), $6)',
      ['NT-04', null, 'account', 'whom', 1, 'which'],
    ],
  ]);
});
