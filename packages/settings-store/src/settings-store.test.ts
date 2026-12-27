import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  DatabaseError,
  openDatabase,
  type ActTransaction,
  type Database,
  type Transaction,
} from '@rcm/data';
import { defineSetting, productSettings } from '@rcm/settings';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import * as exported from './index.ts';
import { change, inForce, type Changed, type InForce, type Target } from './index.ts';
import { storeOf } from './store.ts';
import {
  a1,
  a2,
  b1,
  firmA,
  firmB,
  firmsSql,
  insideOf,
  nowhere,
  people,
  tokenOf,
  type Person,
} from './test-support/firms.ts';

const server = startServer();
let pooler: Pooler;
const opened: Database[] = [];

/** A database of the test that uses it, so that no test meets the rows of another. */
async function made(more = ''): Promise<{ name: string; db: Database }> {
  const name = await productDatabase(server);
  server.sql(name, `${firmsSql}\n${more.replaceAll('%name', name)}`);
  const db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 3,
  });
  opened.push(db);
  return { name, db };
}

let name: string;
let db: Database;
before(async () => {
  pooler = await productPooler(server);
  ({ name, db } = await made());
});
after(async () => {
  for (const one of opened) await one.end();
  server.stop();
});

const shown = 'support.patients_shown_30d';
const phone = 'firm.callback_number';
/** Settings that the product has none of yet, beside its own. */
const { change: changeOf, inForce: inForceOf } = storeOf([
  ...productSettings,
  defineSetting({
    key: 'sample.practice_days',
    module: 'P6',
    type: { kind: 'whole', min: 1, max: 30 },
    unit: 'days',
    level: 'practice',
    default: 10,
    change: { by: 'permission', permission: 'sample.settings.manage', reauthentication: true },
    secondPerson: 'to_weaken',
    weaker: 'higher',
  }),
  defineSetting({
    key: 'sample.practice_word',
    module: 'P6',
    type: { kind: 'choice', values: ['first', 'second'] },
    level: 'practice',
    default: 'none',
    change: { by: 'permission', permission: 'sample.settings.manage', reauthentication: false },
    secondPerson: 'never',
    weaker: 'none',
  }),
  defineSetting({
    key: 'sample.insurer_days',
    module: 'P6',
    type: { kind: 'whole', min: 1, max: 30 },
    level: 'insurer',
    default: 10,
    change: { by: 'permission', permission: 'sample.settings.manage', reauthentication: false },
    secondPerson: 'never',
    weaker: 'none',
  }),
  defineSetting({
    key: 'sample.fixed_days',
    module: 'P6',
    type: { kind: 'whole', min: 7, max: 8 },
    level: 'firm',
    default: 7,
    change: { by: 'release' },
    secondPerson: 'never',
    weaker: 'none',
  }),
]);

const reading = (who: Person, key: string, target?: Target, from = db): Promise<InForce> =>
  insideOf(from)(who, (tx) => inForceOf(tx, key, target));

interface Sent {
  target?: Target;
  reason?: unknown;
  replaces?: unknown;
}
const own = 'caller.own';
const act = <T>(who: Person, work: (tx: ActTransaction) => Promise<T>, from = db): Promise<T> =>
  from.act(tokenOf(who), { action: 'setting.change' }, work).then((answer) => {
    assert.ok(answer.opened, `${who} did not open`);
    return answer.value;
  });
/** Asks for a change in the transaction of an act. */
const asked = (
  tx: ActTransaction,
  key: string,
  input: unknown,
  { target, reason = 'an invented reason', replaces = 0 }: Sent,
): Promise<Changed> =>
  changeOf(tx, key, target, input, { reason: reason as string, replaces: replaces as number });
/**
 * A change as a request sends it. One that wrote nothing is committed all the same, with an
 * event of the caller's own: had it left a row or an event, both would be found.
 */
const sending = (
  who: Person,
  key: string,
  input: unknown,
  sent: Sent = {},
  from = db,
): Promise<Changed> =>
  act(
    who,
    async (tx) => {
      const result = await asked(tx, key, input, sent);
      if (result.answer !== 'ok' || !result.changed) await tx.audit({ detail: { key: own } });
      return result;
    },
    from,
  );

const rows = (of = name): string[] =>
  server
    .sql(of, 'SELECT t::text FROM settings.setting t ORDER BY in_force_from')
    .split('\n')
    .filter((row) => row !== '');
/** What each event says, oldest first. */
const events = (of = name): Record<string, unknown>[] =>
  JSON.parse(
    server.sql(
      of,
      `SELECT coalesce(json_agg(json_build_object(
                'firm', firm_id, 'practice', practice_id, 'action', action, 'outcome', outcome,
                'record', record_type, 'named', practice_identifier IS NOT NULL, 'detail', detail)
              ORDER BY occurred_at, id), '[]') FROM audit.event`,
    ),
  ) as Record<string, unknown>[];
/** The answer of a change that leaves no row, and no event but the caller's own. */
async function leavesNothing(
  who: Person,
  key: string,
  input: unknown,
  sent: Sent = {},
): Promise<Changed> {
  const [rowsBefore, eventsBefore] = [rows(), events()];
  const result = await sending(who, key, input, sent);
  assert.deepEqual(rows(), rowsBefore, key);
  const [more, ...others] = events().slice(eventsBefore.length);
  assert.deepEqual([more?.detail, others], [{ key: own }, []], key);
  return result;
}
const set = (version: number): Changed => ({ answer: 'ok', changed: true, version });
/** Rows that were written past the function, as the superuser. */
const written = (
  key: string,
  practice: string | null,
  value: string,
  version = 1,
  from = 'clock_timestamp()',
): void => {
  server.sql(
    name,
    `INSERT INTO settings.setting (firm_id, key, practice_id, value, version, replaced_version, weakens, reason, written_by, in_force_from)
     VALUES ('${firmA}', '${key}', ${practice === null ? 'NULL' : `'${practice}'`}, '${value}', ${String(version)}, ${String(version - 1)}, false, 'invented', 'release', ${from})`,
  );
};

function signal(): { given: Promise<void>; give: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    given: promise,
    give: () => {
      resolve(undefined);
    },
  };
}

test('settings store: a key that the catalogue lacks is neither read nor written [FR-P6-002]', async () => {
  assert.deepEqual(Object.keys(exported).sort(), ['change', 'inForce']);
  // The two functions as the product has them know the settings of the product alone.
  await act('admin', async (tx) => {
    const sent = { reason: 'an invented reason', replaces: 0 };
    assert.deepEqual(await inForce(tx, 'sample.practice_days', { practice: a1 }), {
      answer: 'not_found',
    });
    assert.deepEqual(await change(tx, 'sample.practice_days', { practice: a1 }, 5, sent), {
      answer: 'not_found',
    });
    assert.equal((await inForce(tx, shown)).answer, 'ok');
    await tx.audit({ detail: { key: own } });
  });
  for (const key of ['support.unknown', '', 'toString', '__proto__', shown.toUpperCase()]) {
    assert.deepEqual(await reading('admin', key), { answer: 'not_found' }, key);
    assert.deepEqual(await leavesNothing('admin', key, 5), { answer: 'not_found' }, key);
  }
  // Nor even when somebody left a row of it.
  written('support.unknown', null, '5');
  assert.deepEqual(await reading('admin', 'support.unknown'), { answer: 'not_found' });

  // What is on the list and is not a firm's to change, and what the operator or an insurer has.
  const platform = productSettings.filter(({ level }) => level === 'platform');
  assert.equal(platform.length, 6);
  for (const key of [...platform.map((entry) => entry.key), 'sample.insurer_days']) {
    assert.deepEqual(await reading('admin', key), { answer: 'refused' }, key);
    assert.deepEqual(await leavesNothing('admin', key, 7), { answer: 'refused' }, key);
  }
  assert.deepEqual(await reading('admin', 'sample.fixed_days'), {
    answer: 'ok',
    text: '7',
    value: 7,
    version: 0,
    from: 'default',
  });
  assert.deepEqual(await leavesNothing('admin', 'sample.fixed_days', 7), { answer: 'refused' });
});

test('settings store: the value in force is the newest row of its own level, else the default [ADR-049]', async () => {
  // Nothing set: every setting of a firm, by hand.
  const defaults: Record<string, [text: string, value: number | null]> = {
    [phone]: ['none', null],
    [shown]: ['50', 50],
    'support.grants_7d': ['3', 3],
    'support.request_expiry_days': ['7', 7],
    'emergency.access_hours': ['24', 24],
  };
  assert.deepEqual(
    productSettings.filter(({ level }) => level === 'firm').map(({ key }) => key),
    Object.keys(defaults),
  );
  for (const [key, [text, value]] of Object.entries(defaults)) {
    assert.deepEqual(
      await reading('admin', key),
      { answer: 'ok', text, value, version: 0, from: 'default' },
      key,
    );
  }

  // Set once, twice, and back to the value of the default: the newest each time.
  const expiry = 'support.request_expiry_days';
  for (const [index, value] of [10, 30, 7].entries()) {
    assert.deepEqual(await sending('admin', expiry, value, { replaces: index }), set(index + 1));
    assert.deepEqual(await reading('staff', expiry), {
      answer: 'ok',
      text: String(value),
      value,
      version: index + 1,
      from: 'firm',
    });
  }
  assert.equal(rows().filter((row) => row.includes(expiry)).length, 3);
  // By its number, not by the letters of it or by the time of the rows.
  for (const version of [4, 5, 6, 7, 8, 9, 10, 11]) {
    const earlier = `clock_timestamp() - interval '${String(version)} days'`;
    written(expiry, null, String(version), version, earlier);
  }
  const newest = await reading('admin', expiry);
  assert.deepEqual(newest, { answer: 'ok', text: '11', value: 11, version: 11, from: 'firm' });

  // A practice without a value of its own takes the firm's, where the setting says so.
  const [first, second, third] = ['+15555550101', '+15555550102', '+15555550103'];
  const ofFirst = { target: { practice: a1 } };
  assert.equal((await reading('admin', phone, { practice: a1 })).answer, 'ok');
  assert.deepEqual(await sending('admin', phone, first), set(1));
  const ofFirm = { answer: 'ok', text: first, value: first, version: 1, from: 'firm' };
  assert.deepEqual(await reading('staff', phone, { practice: a1 }), ofFirm);
  // Its own value begins at its own first version, even when it is the same as the firm's.
  assert.deepEqual(await leavesNothing('staff', phone, first, { ...ofFirst, replaces: 1 }), {
    answer: 'conflict',
  });
  assert.deepEqual(await sending('staff', phone, first, ofFirst), set(1));
  assert.deepEqual(await sending('staff', phone, second, { ...ofFirst, replaces: 1 }), set(2));
  const ofPractice = { answer: 'ok', text: second, value: second, version: 2, from: 'practice' };
  assert.deepEqual(await reading('staff', phone, { practice: a1 }), ofPractice);
  assert.deepEqual(await reading('admin', phone, { practice: a2 }), ofFirm);
  assert.deepEqual(await reading('admin', phone), ofFirm);
  assert.deepEqual(await sending('admin', phone, third, { replaces: 1 }), set(2));
  assert.deepEqual(await reading('admin', phone, { practice: a1 }), ofPractice);

  // Any other setting has its own level alone: a row of another level decides nothing.
  written('sample.practice_days', null, '5');
  written('support.grants_7d', a1, '1');
  const tenDays = { answer: 'ok', text: '10', value: 10, version: 0, from: 'default' };
  assert.deepEqual(await reading('admin', 'sample.practice_days', { practice: a1 }), tenDays);
  const threeGrants = { answer: 'ok', text: '3', value: 3, version: 0, from: 'default' };
  assert.deepEqual(await reading('admin', 'support.grants_7d'), threeGrants);
  // And the first change of a practice is judged against its default, not against that row.
  assert.deepEqual(await sending('admin', 'sample.practice_days', 8, ofFirst), set(1));
  assert.deepEqual(await reading('staff', 'sample.practice_days', { practice: a1 }), {
    ...{ answer: 'ok', text: '8', value: 8, version: 1, from: 'practice' },
  });
  assert.deepEqual(
    await leavesNothing('admin', 'sample.practice_days', 9, { ...ofFirst, replaces: 1 }),
    { answer: 'needs_second_person' },
  );
  // A code, where nothing was in force.
  assert.deepEqual(await sending('admin', 'sample.practice_word', 'second', ofFirst), set(1));
});

test('settings store: a target that does not fit the setting or the scope is not found [ADR-049, SR-P2-014]', async () => {
  const notFound = { answer: 'not_found' };
  const days = 'sample.practice_days';
  const targets: [Person, string, Target | undefined][] = [
    // Of another firm, not held, of nobody, and no identifier of ours at all.
    ['admin', phone, { practice: b1 }],
    ['staff', phone, { practice: a2 }],
    ['admin', phone, { practice: nowhere }],
    ['admin', phone, { practice: '' }],
    ['admin', phone, { practice: 'a practice' }],
    ['admin', phone, { practice: a1.toUpperCase() }],
    ['admin', phone, { practice: 7 as unknown as string }],
    ['admin', phone, { practice: null as unknown as string }],
    ['admin', days, { practice: b1 }],
    ['staff', days, { practice: a2 }],
    ['elsewhere', days, { practice: a1 }],
    // One where none is asked for, and none where one is.
    ['admin', shown, { practice: a1 }],
    ['admin', days, undefined],
  ];
  for (const [who, key, target] of targets) {
    const said = `${who} ${key} ${String(target?.practice)}`;
    assert.deepEqual(await reading(who, key, target), notFound, said);
    const sent = target === undefined ? {} : { target };
    assert.deepEqual(await leavesNothing(who, key, 5, sent), notFound, said);
  }
});

test('settings store: a value outside its type or range is refused before anything is written [SR-P6-09]', async () => {
  const invalid = (problem: string): Changed => ({ answer: 'invalid_input', problem }) as Changed;
  const values: [string, unknown, string][] = [
    [shown, 9, 'range'],
    [shown, 201, 'range'],
    [shown, '040', 'type'],
    [shown, ' 40', 'type'],
    [shown, '4e1', 'type'],
    [shown, 40.5, 'type'],
    [shown, null, 'type'],
    [shown, undefined, 'type'],
    [shown, [40], 'type'],
    [phone, '5555550101', 'type'],
    [phone, '+1 555 555 0101', 'type'],
    [phone, '+15555550101\n', 'type'],
    [phone, 'none', 'type'],
  ];
  for (const [key, value, problem] of values) {
    // Refused for itself, and the answer does not repeat it.
    assert.deepEqual(await leavesNothing('admin', key, value), invalid(problem), String(value));
  }
  const reasons = ['', '   ', '\t\n', 'x'.repeat(1001), 'a\0b', '\ud800', 7, null, undefined];
  for (const reason of reasons.slice(0, -1)) {
    assert.deepEqual(await leavesNothing('admin', shown, 40, { reason }), invalid('reason'));
  }
  // As long as it may be, in characters, with what stands around it left out.
  const { db: other, name: of } = await made();
  const long = '😀'.repeat(1000);
  assert.deepEqual(await sending('admin', shown, 40, { reason: `  ${long}\n` }, other), set(1));
  assert.equal(server.sql(of, 'SELECT reason FROM settings.setting'), long);
});

test('settings store: with two faults the earlier step answers [FR-P6-002, FR-P6-005]', async () => {
  const { db: other, name: of } = await made();
  assert.deepEqual(await sending('admin', shown, 40, {}, other), set(1));
  const kept = rows(of);
  const bad = { target: { practice: b1 }, reason: '', replaces: 9 };
  const cases: [string, unknown, Sent, Changed][] = [
    ['support.unknown', 'x', bad, { answer: 'not_found' }],
    ['export.link_days', 'x', bad, { answer: 'refused' }],
    ['sample.fixed_days', 'x', bad, { answer: 'refused' }],
    [shown, 'x', bad, { answer: 'not_found' }],
    [shown, 'x', { reason: '', replaces: 9 }, { answer: 'invalid_input', problem: 'type' }],
    [shown, 201, { reason: '', replaces: 9 }, { answer: 'invalid_input', problem: 'range' }],
    [shown, 200, { reason: '', replaces: 9 }, { answer: 'invalid_input', problem: 'reason' }],
    [shown, 200, { replaces: 9 }, { answer: 'conflict' }],
    [shown, 40, { replaces: 9 }, { answer: 'conflict' }],
    [shown, 200, { replaces: 1 }, { answer: 'needs_second_person' }],
    // Where a second person is always asked, the value in force itself needs one too.
    ['emergency.access_hours', 24, {}, { answer: 'needs_second_person' }],
  ];
  for (const [key, value, sent, expected] of cases) {
    const result = await sending('admin', key, value, sent, other);
    assert.deepEqual(result, expected, `${key} ${String(value)}`);
  }
  assert.deepEqual(rows(of), kept);
});

test('settings store: a change adds a row and takes none away, with its reason and what it replaced [GR-06]', async () => {
  const { db: other, name: of } = await made();
  const table = (): string =>
    server.sql(
      of,
      `SELECT firm_id, key, practice_id, value, version, replaced_version, weakens, reason,
              written_by, set_by, in_force_from <= clock_timestamp()
         FROM settings.setting ORDER BY in_force_from`,
    );
  const rowsOf: string[] = [];
  const expected = (...columns: string[]): void => {
    rowsOf.push(columns.join('|'));
    assert.equal(table(), rowsOf.join('\n'));
  };
  const { admin, staff } = people;
  await sending('admin', shown, '40', { reason: ' fewer at once ' }, other);
  expected(firmA, shown, '', '40', '1', '0', 'f', 'fewer at once', 'person', admin.account, 't');
  await sending('admin', shown, 30, { reason: 'fewer still', replaces: 1 }, other);
  expected(firmA, shown, '', '30', '2', '1', 'f', 'fewer still', 'person', admin.account, 't');
  const sent = { target: { practice: a1 }, reason: 'its own desk' };
  await sending('staff', phone, '+15555550104', sent, other);
  const desk = [firmA, phone, a1, '+15555550104', '1', '0', 'f', 'its own desk'];
  expected(...desk, 'person', staff.account, 't');

  // The value in force again: done, and nothing is written.
  for (const again of [30, '30']) {
    assert.deepEqual(await sending('admin', shown, again, { replaces: 2 }, other), {
      answer: 'ok',
      changed: false,
      version: 2,
    });
  }
  assert.equal(table(), rowsOf.join('\n'));
  assert.deepEqual(
    events(of).map(({ detail }) => (detail as { key: string }).key),
    [shown, shown, phone, own, own],
  );
});

test('settings store: one person cannot weaken, and the judgement is made on what is in force at the write [FR-P6-005]', async () => {
  const second = { answer: 'needs_second_person' };
  const conflict = { answer: 'conflict' };
  // Stronger, then two that are weaker than what is in force: the second is under the default.
  for (const [value, replaces, expected] of [
    [51, 0, second],
    [60, 0, second],
    [40, 0, set(1)],
    [60, 1, second],
    [45, 1, second],
    [50, 1, second],
    // Judged against what somebody saw before, it would pass.
    [45, 0, conflict],
    [39, 0, conflict],
    [39, 2, conflict],
    [39, '1', conflict],
    [39, NaN, conflict],
    [39, 1, set(2)],
  ] as const) {
    const ask = expected === conflict || expected === second ? leavesNothing : sending;
    assert.deepEqual(await ask('admin', shown, value, { replaces }), expected, String(value));
  }

  // Two at once, both judged on the default of 50: to 40, and to 45, which is stronger than
  // 50 and weaker than 40. One of them writes when both have judged: the other is too late.
  for (const [early, late] of [
    [40, 45],
    [45, 40],
  ] as const) {
    const { db: other, name: of } = await made();
    const [isJudged, mayWrite] = [signal(), signal()];
    const waiting = act(
      'admin',
      async (tx) => {
        const slow: ActTransaction = {
          ...tx,
          attempt: async (work) => {
            isJudged.give();
            await mayWrite.given;
            return tx.attempt(work);
          },
        };
        const result = await asked(slow, shown, late, {});
        await tx.audit({ detail: { key: own } });
        return result;
      },
      other,
    );
    await Promise.race([isJudged.given, waiting]);
    assert.deepEqual(await sending('admin', shown, early, {}, other), set(1));
    mayWrite.give();
    assert.deepEqual(await waiting, conflict, String(late));
    assert.equal(server.sql(of, 'SELECT value FROM settings.setting'), String(early));
    // Asked again on what is in force now, it is judged on that.
    assert.deepEqual(
      await sending('admin', shown, late, { replaces: 1 }, other),
      late > early ? second : set(2),
    );
  }

  // The same with the first still open: the second waits for it, and knows what came of it.
  const patient = 'ALTER ROLE rcm_application IN DATABASE %name SET lock_timeout = 0;';
  for (const [first, next, isKept] of [
    [40, 45, true],
    [45, 40, true],
    [40, 45, false],
  ] as const) {
    const { db: other, name: of } = await made(patient);
    const isWritten = signal();
    const stop = new Error('the first is undone');
    const holding = act(
      'admin',
      async (tx) => {
        const result = await asked(tx, shown, first, {});
        isWritten.give();
        // Until another transaction waits for this one; the database ends one that is alone.
        for (;;) {
          const [row] = await tx.query<{ waiting: number }>(
            `SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks
              WHERE locktype = 'transactionid' AND NOT granted`,
          );
          if ((row?.waiting ?? 0) > 0) break;
        }
        if (!isKept) throw stop;
        return result;
      },
      other,
    ).catch((error: unknown) => error);
    await Promise.race([isWritten.given, holding]);
    const answer = await sending('admin', shown, next, {}, other);
    assert.deepEqual(await holding, isKept ? set(1) : stop);
    assert.deepEqual(answer, isKept ? conflict : set(1));
    const kept = server.sql(of, 'SELECT value FROM settings.setting');
    assert.equal(kept, String(isKept ? first : next));
  }
});

test('settings store: only the version that somebody else wrote is a conflict [FR-P6-005]', async () => {
  const { db: other, name: of } = await made();
  // The trail knows her already: no event waits for another, and only the row does.
  await act('admin', (tx) => tx.audit({ detail: { key: own } }), other);
  // The first stays open longer than a writer waits: busy, not a conflict, and the same
  // change may be sent again.
  const [isWritten, mayEnd] = [signal(), signal()];
  const holding = act(
    'admin',
    async (tx) => {
      const result = await asked(tx, shown, 40, {});
      isWritten.give();
      await mayEnd.given;
      return result;
    },
    other,
  );
  await Promise.race([isWritten.given, holding]);
  const isBusy = (error: unknown): boolean =>
    error instanceof DatabaseError && error.kind === 'lock_timeout';
  try {
    await assert.rejects(sending('admin', shown, 45, {}, other), isBusy);
  } finally {
    mayEnd.give();
  }
  assert.deepEqual(await holding, set(1));

  // Any other refusal of the row is a defect of ours, and the value is not in the error.
  for (const rule of ['CHECK (version < 2)', 'UNIQUE (firm_id, key)']) {
    server.sql(of, `ALTER TABLE settings.setting ADD CONSTRAINT extra ${rule}`);
    const error = await sending('admin', shown, 33, { replaces: 1 }, other).catch(
      (thrown: unknown) => thrown,
    );
    assert.ok(error instanceof DatabaseError, rule);
    assert.equal(error.kind, 'defect', rule);
    assert.doesNotMatch(`${JSON.stringify(error)} ${String(error)}`, /33/, rule);
    server.sql(of, 'ALTER TABLE settings.setting DROP CONSTRAINT extra');
  }
});

test("settings store: another firm's values are not there [NFR-ISO]", async () => {
  const { db: other, name: of } = await made();
  const [ofA, ofB] = ['+15555550105', '+15555550106'];
  await sending('admin', phone, ofA, {}, other);
  await sending('admin', phone, ofA, { target: { practice: a1 } }, other);
  const kept = rows(of);
  const nothing = { answer: 'ok', text: 'none', value: null, version: 0, from: 'default' };
  assert.deepEqual(await reading('elsewhere', phone, undefined, other), nothing);
  assert.deepEqual(await reading('elsewhere', phone, { practice: b1 }, other), nothing);
  assert.deepEqual(await reading('elsewhere', phone, { practice: a1 }, other), {
    answer: 'not_found',
  });
  // The same key begins at its own first version there, and touches nothing of the first firm.
  assert.deepEqual(await sending('elsewhere', phone, ofB, {}, other), set(1));
  assert.deepEqual(rows(of).slice(0, 2), kept);
  const [firstFirm, otherFirm] = [
    await reading('admin', phone, undefined, other),
    await reading('elsewhere', phone, undefined, other),
  ];
  assert.deepEqual(firstFirm, { answer: 'ok', text: ofA, value: ofA, version: 1, from: 'firm' });
  assert.deepEqual(otherFirm, { answer: 'ok', text: ofB, value: ofB, version: 1, from: 'firm' });
  assert.equal(
    server.sql(of, `SELECT count(*) FROM settings.setting WHERE firm_id = '${firmB}'`),
    '1',
  );
});

test('settings store: a change and its event are kept together or not at all [FR-P3]', async () => {
  const { db: other, name: of } = await made();
  const number = '+15555550107';
  const reason = 'a new desk';
  await sending('admin', phone, number, { reason }, other);
  await sending('staff', phone, number, { reason, target: { practice: a1 } }, other);
  const detail = { key: phone, version: 1, replaced_version: 0, weakens: false };
  const event = { firm: firmA, action: 'setting.change', outcome: 'done', record: null, detail };
  const both = [
    // Of the whole firm: its trail says which firm, and there is nothing more to name.
    { ...event, practice: null, named: false },
    { ...event, practice: a1, named: true },
  ];
  assert.deepEqual(events(of), both);

  // The act fails after the change: no row, and one event that says it failed.
  const kept = rows(of);
  const stop = new Error('the act fails after the change');
  await assert.rejects(
    act(
      'admin',
      async (tx) => {
        const next = '+15555550108';
        assert.deepEqual(await asked(tx, phone, next, { replaces: 1 }), set(2));
        throw stop;
      },
      other,
    ),
    stop,
  );
  assert.deepEqual(rows(of), kept);
  const failed = { ...event, practice: null, named: false, outcome: 'failed', detail: null };
  assert.deepEqual(events(of), [...both, failed]);
  // The event cannot be written: the row is not kept either.
  server.sql(of, `UPDATE audit.action SET detail_keys = '{key}' WHERE code = 'setting.change'`);
  await assert.rejects(sending('admin', phone, '+15555550109', { replaces: 1 }, other));
  assert.deepEqual(rows(of), kept);

  // Neither the value nor the words of the reason are anywhere in the trail.
  const trail = ['event', 'event_record', 'identity_record', 'event_unsealed']
    .map((table) => server.sql(of, `SELECT t::text FROM audit.${table} t`))
    .join('\n');
  assert.ok(trail.includes(phone));
  assert.doesNotMatch(trail, /5555550|desk/);
});

test('settings store: a stored text that is no value of its setting fails, and is not told [SR-P6-09]', async () => {
  const { db: other, name: of } = await made(
    `INSERT INTO settings.setting (firm_id, key, value, version, replaced_version, weakens, reason, written_by)
     VALUES ('${firmA}', '${shown}', '+15555550110', 1, 0, false, 'invented', 'release');`,
  );
  const isPlain = (error: unknown): boolean =>
    error instanceof Error &&
    error.message.includes(shown) &&
    !String(error.stack).includes('5550110');
  await assert.rejects(reading('admin', shown, undefined, other), isPlain);
  await assert.rejects(sending('admin', shown, 40, { replaces: 1 }, other), isPlain);
  assert.equal(rows(of).length, 1);
});

/** A step of a plan that was run, as the server tells it. */
interface Step {
  'Node Type': string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  Plans?: Step[];
}
const stepsOf = (step: Step): Step[] => [step, ...(step.Plans ?? []).flatMap(stepsOf)];

test('settings store: the value in force is one row of the index, however long its history [ADR-049]', async (t) => {
  const history = (practice: string): string =>
    `INSERT INTO settings.setting (firm_id, key, practice_id, value, version, replaced_version, weakens, reason, written_by)
     SELECT '${firmA}', '${phone}', ${practice}, '+1555555' || lpad(n::text, 5, '0'), n, n - 1, false, 'invented', 'release'
       FROM generate_series(1, 10000) n;`;
  const { db: other, name: of } = await made(
    `${history(`'${a1}'`)} ${history(`'${a2}'`)} ${history('NULL')} ANALYZE settings.setting;`,
  );
  // The statements themselves, as the application role runs them under its scope.
  const statements: { text: string; values: readonly unknown[] }[] = [];
  await insideOf(other)('staff', async (tx) => {
    const told: Transaction = {
      ...tx,
      query: (text, values = []) => {
        if (text.includes('settings.setting')) statements.push({ text, values });
        return tx.query(text, values);
      },
    };
    const newest = '+155555510000';
    const own = await inForceOf(told, phone, { practice: a1 });
    assert.deepEqual(own, {
      ...{ answer: 'ok', text: newest, value: newest, version: 10000, from: 'practice' },
    });
    assert.deepEqual(await inForceOf(told, phone), { ...own, from: 'firm' });
  });
  assert.equal(statements.length, 2);
  for (const { text, values } of statements) {
    const told = server.script(
      of,
      'rcm_application',
      `BEGIN;
       \\o /dev/null
       SELECT * FROM platform.scope_begin('${tokenOf('staff')}');
       \\o
       EXPLAIN (ANALYZE, FORMAT JSON) ${text} \\bind ${values.map((value) => `'${String(value)}'`).join(' ')} \\g
       ROLLBACK;`,
    );
    const [plan] = JSON.parse(told) as { Plan: Step }[];
    assert.ok(plan);
    const read = stepsOf(plan.Plan).find((step) => step['Index Name'] === 'setting_version');
    t.diagnostic(`${read?.['Node Type'] ?? told} ${read?.['Index Cond'] ?? ''}`);
    assert.equal(read?.['Actual Rows'], 1);
    assert.equal(read['Rows Removed by Filter'] ?? 0, 0);
    assert.match(read['Index Cond'] ?? '', /firm_id = .* AND \(key = .* AND \(target = /);
  }
});
