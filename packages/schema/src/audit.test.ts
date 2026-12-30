import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { eventColumns as sealedColumns, recordColumns } from '@rcm/audit-seal';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { readMigrations } from './files.ts';
import { migrate } from './migrate.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { isOfAPerson, kinds, openerSql, opens, type Stated } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const packageFolder = resolve(import.meta.dirname, '..');
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const [a1, a2, b1] = [uuid('a1'), uuid('a2'), uuid('b1')];
const [admin, biller, adminB] = [uuid('c1'), uuid('c2'), uuid('d1')];
const [claim, other, patient, session] = [uuid('f1'), uuid('f2'), uuid('f3'), uuid('e1')];

const notPermitted = '42501';
const notAllowed = '23514';
const noSuchRow = '23503';
const notAValue = '22023';
const firmTables = ['event', 'event_record', 'event_unsealed', 'identity_record'];
const lists = ['action', 'record_type', 'reason_code'];

/** The columns of an event, in their order. The seal covers every one of them. */
const eventColumns = [
  'id uuid',
  'firm_id uuid',
  'practice_id uuid',
  'practice_identifier uuid',
  'occurred_at timestamp with time zone',
  'actor_identifier uuid',
  'actor_roles text[]',
  'job_id uuid',
  'on_behalf text',
  'agent_task_id uuid',
  'agent_turn_id uuid',
  'instruction_entry_id uuid',
  'instruction_entry_hash bytea',
  'support_grant_id uuid',
  'tool text',
  'action text',
  'record_type text',
  'record_identifier uuid',
  'patient_identifier uuid',
  'page_number integer',
  'outcome text',
  'session_id uuid',
  'source_address inet',
  'country text',
  'reason_code text',
  'restricted_entry_id uuid',
  'restricted_entry_hash bytea',
  'record_version_before integer',
  'record_version_after integer',
  'content_hash bytea',
  'second_person_identifier uuid',
  'record_count integer',
  'record_list uuid',
  'part_count integer',
  'detail jsonb',
];

/** A role given to a person, in force or as it is said to stand. */
function grantRow(firm: string, person: string, role: string, state = 'in_force'): string {
  return `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state, ended_at)
    VALUES ('${firm}', '${person}', 'firm_user', '${role}', 'firm', '${state}', ${state === 'ended' ? 'now()' : 'NULL'})`;
}

const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${admin}', '${firmA}', 'firm_user', 'active'), ('${biller}', '${firmA}', 'firm_user', 'active'),
       ('${adminB}', '${firmB}', 'firm_user', 'active');
INSERT INTO audit.action (code, class, detail_keys) VALUES
  ('claim.change', 'change', '{}'), ('claim.view', 'view', '{}'),
  ('claim.list', 'list', '{filter,count,kinds,found,since}'), ('claim.export', 'export', '{kind}');
INSERT INTO audit.record_type (code, of_practice) VALUES ('claim', true), ('role', false);
INSERT INTO audit.reason_code (code) VALUES ('entered_in_error');
INSERT INTO identity.role_key (code, side) VALUES
  ('firm_administrator', 'firm'), ('biller', 'firm'), ('team_lead', 'firm'), ('poster', 'firm');
${grantRow(firmA, admin, 'firm_administrator')};
`;

let name: string;
before(async () => {
  name = server.createDatabase();
  server.sql(name, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  await migrate({
    url: server.url(name, 'rcm_migration'),
    folder: join(packageFolder, 'migrations'),
  });
  server.sql(name, openerSql);
  server.sql(name, fixture);
  for (const [id, firm, person] of [
    [jobOfBiller, firmA, biller],
    [nextOfBiller, firmA, biller],
    [jobOfAdmin, firmA, admin],
    [jobOfB, firmB, adminB],
  ] as const) {
    server.sql(name, jobRow(id, firm, person));
  }
});

/** A job of each: two of one person, one of a colleague and one of the other firm. */
const [jobOfBiller, nextOfBiller, jobOfAdmin, jobOfB] = [
  uuid('71'),
  uuid('72'),
  uuid('73'),
  uuid('74'),
];
const jobRow = (id: string, firm: string, person: string): string =>
  `INSERT INTO identity.job (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
   VALUES ('${id}', '${firm}', '${person}', 'claim.work', true, 0, true, 'queued')`;

const everywhere: Stated = { firm: firmA, account: admin, all: true, session };
const inOne: Stated = { firm: firmA, account: biller, practices: [a1] };

const casts: Record<string, string> = {
  practice: 'uuid',
  record: 'uuid',
  patient: 'uuid',
  records: 'jsonb',
  content_hash: 'bytea',
  second_person: 'uuid',
  detail: 'jsonb',
  session: 'uuid',
  job: 'uuid',
  source_address: 'inet',
};
type Given = Record<string, string | number | null>;

/** The call, with its arguments by name. */
const call = (given: Given): { text: string; values: unknown[] } => {
  const names = Object.keys(given);
  const list = names.map((key, index) => {
    const cast = casts[key];
    return `${key} => $${String(index + 1)}${cast === undefined ? '' : `::${cast}`}`;
  });
  return {
    text: `SELECT platform.audit_append(${list.join(', ')}) AS id`,
    values: Object.values(given),
  };
};

const asApplication = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(name, 'rcm_application'), work);
const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(name), work);

/**
 * One event, committed under the stated scope. Its id. Where the call says nothing of a session
 * it gives that of the scope, as the data package does.
 */
async function appended(stated: Stated | null, given: Given): Promise<string> {
  return asApplication(async (client) => {
    await client.query('BEGIN');
    try {
      const opened =
        stated === null
          ? undefined
          : (await client.query<{ session: string | null }>(opens(stated))).rows[0];
      const { rows } = await client.query<{ id: string }>(
        call(opened?.session ? { session: opened.session, ...given } : given),
      );
      await client.query('COMMIT');
      return rows[0]?.id ?? '';
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

/** The code with which the call is refused under the stated scope, or 'written'. */
const refusal = (stated: Stated | null, given: Given): Promise<string> =>
  appended(stated, given).then(
    () => 'written',
    (error: unknown) => (error as { code?: string }).code ?? 'no code',
  );

type Row = Record<string, unknown>;
const read = (text: string, values: unknown[] = []): Promise<Row[]> =>
  asSuperuser(async (client) => (await client.query<Row>(text, values)).rows);
const eventOf = async (id: string): Promise<Row> => {
  const [row] = await read('SELECT * FROM audit.event WHERE id = $1', [id]);
  assert.ok(row, 'the event is there');
  return row;
};
const identifierOf = async (firm: string, type: string, subject: string): Promise<unknown> =>
  (
    await read(
      `SELECT internal_identifier FROM audit.identity_record
        WHERE firm_id = $1 AND subject_type = $2 AND subject_id = $3`,
      [firm, type, subject],
    )
  )[0]?.internal_identifier;
/** How many rows the four tables of a firm hold together. */
const rowsHeld = async (): Promise<unknown> =>
  (
    await read(
      `SELECT ${firmTables.map((table) => `(SELECT count(*) FROM audit.${table})`).join(' + ')} AS rows`,
    )
  )[0]?.rows;
const base: Given = { action: 'claim.change', outcome: 'done' };

test('audit: an event holds its fixed fields, each present or empty [FR-P3-003]', async () => {
  const columns = await read(
    `SELECT a.attname || ' ' || pg_catalog.format_type(a.atttypid, NULL) AS described
       FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = 'audit.event'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
  );
  assert.deepEqual(
    columns.map(({ described }) => described),
    eventColumns,
  );

  const hash = 'ab'.repeat(32);
  const before = Date.now();
  const full = await appended(everywhere, {
    ...base,
    practice: a1,
    record_type: 'claim',
    record: claim,
    patient,
    page_number: 3,
    records: JSON.stringify([
      { type: 'claim', id: other, patient, practice: a2 },
      { type: 'role', id: uuid('f9') },
    ]),
    version_before: 4,
    version_after: 5,
    content_hash: `\\x${hash}`,
    second_person: biller,
    reason_code: 'entered_in_error',
    record_count: 2,
    detail: null,
    session,
    source_address: '2001:db8::7',
    country: 'US',
  });
  const event = await eventOf(full);
  assert.match(full, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  const occurred = (event.occurred_at as Date).getTime();
  assert.ok(occurred >= before - 5000 && occurred <= Date.now() + 5000);
  assert.deepEqual(
    { ...event, occurred_at: null, content_hash: (event.content_hash as Buffer).toString('hex') },
    {
      id: full,
      firm_id: firmA,
      practice_id: a1,
      practice_identifier: await identifierOf(firmA, 'practice', a1),
      occurred_at: null,
      actor_identifier: await identifierOf(firmA, 'account', admin),
      actor_roles: ['firm_administrator'],
      job_id: null,
      on_behalf: 'none',
      agent_task_id: null,
      agent_turn_id: null,
      instruction_entry_id: null,
      instruction_entry_hash: null,
      support_grant_id: null,
      tool: null,
      action: 'claim.change',
      record_type: 'claim',
      record_identifier: await identifierOf(firmA, 'claim', claim),
      patient_identifier: await identifierOf(firmA, 'patient', patient),
      page_number: 3,
      outcome: 'done',
      session_id: session,
      source_address: '2001:db8::7',
      country: 'US',
      reason_code: 'entered_in_error',
      restricted_entry_id: null,
      restricted_entry_hash: null,
      record_version_before: 4,
      record_version_after: 5,
      content_hash: hash,
      second_person_identifier: await identifierOf(firmA, 'account', biller),
      record_count: 2,
      record_list: null,
      part_count: 2,
      detail: null,
    },
  );
  assert.deepEqual(
    await read(
      `SELECT firm_id, position, practice_id, record_type, record_identifier, patient_identifier
         FROM audit.event_record WHERE event_id = $1 ORDER BY position`,
      [full],
    ),
    [
      {
        firm_id: firmA,
        position: 1,
        practice_id: a2,
        record_type: 'claim',
        record_identifier: await identifierOf(firmA, 'claim', other),
        patient_identifier: await identifierOf(firmA, 'patient', patient),
      },
      {
        firm_id: firmA,
        position: 2,
        practice_id: null,
        record_type: 'role',
        record_identifier: await identifierOf(firmA, 'role', uuid('f9')),
        patient_identifier: null,
      },
    ],
  );
  const [waiting] = await read(
    'SELECT firm_id, occurred_at FROM audit.event_unsealed WHERE event_id = $1',
    [full],
  );
  assert.deepEqual(waiting, { firm_id: firmA, occurred_at: event.occurred_at });

  // Asked nothing else: every other field is empty, and says so.
  const least = await eventOf(
    await appended({ firm: firmA }, { action: 'claim.view', outcome: 'refused' }),
  );
  const filled = Object.entries(least)
    .filter(([, value]) => value !== null)
    .map(([key]) => key);
  assert.deepEqual(filled, [
    'id',
    'firm_id',
    'occurred_at',
    'on_behalf',
    'action',
    'outcome',
    'session_id',
    'part_count',
  ]);
  assert.deepEqual([least.on_behalf, least.outcome, least.part_count], ['none', 'refused', 0]);
  // The agent's work says so; whose work it is comes from the scope alone.
  const byAgent = await eventOf(await appended({ ...everywhere, origin: 'agent' }, base));
  assert.equal(byAgent.on_behalf, 'agent');
  assert.equal(await refusal(everywhere, { ...base, outcome: 'fine' }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, action: 'claim.forget' }), noSuchRow);
  assert.equal(
    await refusal(everywhere, { ...base, record_type: 'letter', record: claim }),
    noSuchRow,
  );
  assert.equal(await refusal(everywhere, { ...base, reason_code: 'because' }), noSuchRow);
  assert.equal(await refusal(everywhere, { ...base, country: 'usa' }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, page_number: 0 }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, version_before: -1 }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, version_after: -1 }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, record_count: -1 }), notAllowed);
  assert.equal(
    await refusal(everywhere, { ...base, version_before: 0, record_count: 0 }),
    'written',
  );
  assert.equal(await refusal(everywhere, { ...base, content_hash: '\\xabcd' }), notAllowed);

  // The parts: a list of at most 100, an export of more, and nothing but what is named.
  const many = (count: number): string =>
    JSON.stringify(Array.from({ length: count }, () => ({ type: 'role', id: other })));
  const listed: Given = { action: 'claim.list', outcome: 'done' };
  assert.equal(
    (await eventOf(await appended(everywhere, { ...listed, records: many(100) }))).part_count,
    100,
  );
  assert.equal(await refusal(everywhere, { ...listed, records: many(101) }), notAValue);
  const exported: Given = { action: 'claim.export', outcome: 'done' };
  assert.equal(
    (await eventOf(await appended(everywhere, { ...exported, records: many(101) }))).part_count,
    101,
  );
  // An export has its limit too.
  assert.equal(await refusal(everywhere, { ...exported, records: many(10_001) }), notAValue);
  for (const wrong of [
    '{}',
    '"claim"',
    '[1]',
    '[{"type": "role"}]',
    '[{"id": "x", "type": "role"}]',
    `[{"type": "role", "id": "${other}", "note": "x"}]`,
    `[{"type": "role", "id": "${other}", "other": "${other}"}]`,
    `[{"type": 7, "id": "${other}"}]`,
    `[{"type": "role", "id": "${other}", "patient": "nobody"}]`,
  ]) {
    assert.equal(await refusal(everywhere, { ...listed, records: wrong }), notAValue, wrong);
  }
});

test('seal: the encoding covers every column of the two tables, in their order [ADR-005]', async () => {
  const columnsOf = (table: string): Promise<Row[]> =>
    read(
      `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, NULL) AS type,
              a.attnotnull AS required
         FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [table],
    );
  // Red here: a column was added or changed. It needs a new version of the encoding.
  assert.deepEqual(await columnsOf('audit.event'), sealedColumns);
  // The key of the event stands in the event itself.
  const [key, ...others] = await columnsOf('audit.event_record');
  assert.equal(key?.name, 'event_id');
  assert.deepEqual(others, recordColumns);
});

test('audit: an event holds no field that takes words [FR-P3-037]', async () => {
  // Every column is of a type that holds no words, or a code that a list or a pattern holds.
  const typed = await read(
    `SELECT c.relname || '.' || a.attname AS described, pg_catalog.format_type(a.atttypid, NULL) AS type
       FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'audit'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND a.attnum > 0 AND NOT a.attisdropped
        AND pg_catalog.format_type(a.atttypid, NULL) NOT IN
            ('uuid', 'integer', 'boolean', 'bytea', 'inet', 'timestamp with time zone')
      ORDER BY 1`,
  );
  assert.deepEqual(
    typed.map(({ described, type }) => `${String(described)} ${String(type)}`),
    [
      'action.class text',
      'action.code text',
      'action.detail_keys text[]',
      'event.action text',
      'event.actor_roles text[]',
      'event.country text',
      'event.detail jsonb',
      'event.on_behalf text',
      'event.outcome text',
      'event.reason_code text',
      'event.record_type text',
      'event.tool text',
      'event_record.record_type text',
      'identity_record.state text',
      'identity_record.subject_type text',
      'reason_code.code text',
      'record_type.code text',
    ],
  );
  // Each of them refuses words, whoever writes: the owner of tables, past every policy.
  const words = 'two words';
  const row = `id, firm_id, occurred_at, on_behalf, action, outcome, part_count`;
  const values = `uuidv7(), '${firmA}', now(), 'none', 'claim.view', 'done', 0`;
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      for (const [statement, code] of [
        [`INSERT INTO audit.action (code, class) VALUES ('${words}', 'view')`, notAllowed],
        [`INSERT INTO audit.action (code, class) VALUES ('fine', '${words}')`, notAllowed],
        [
          `INSERT INTO audit.action (code, class, detail_keys) VALUES ('fine', 'view', '{"${words}"}')`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.record_type (code, of_practice) VALUES ('${words}', false)`,
          notAllowed,
        ],
        [`INSERT INTO audit.reason_code (code) VALUES ('${words}')`, notAllowed],
        [`INSERT INTO audit.event (${row}, tool) VALUES (${values}, '${words}')`, notAllowed],
        [`INSERT INTO audit.event (${row}, country) VALUES (${values}, 'us')`, notAllowed],
        [`INSERT INTO audit.event (${row}, reason_code) VALUES (${values}, '${words}')`, noSuchRow],
        [`INSERT INTO audit.event (${row}, record_type) VALUES (${values}, '${words}')`, noSuchRow],
        [
          `INSERT INTO audit.event (${row}, actor_roles) VALUES (${values}, '{"${words}"}')`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.event (${row}, detail) VALUES (${values}, '{"kind": "${words}"}')`,
          notAllowed,
        ],
        [`INSERT INTO audit.event (${row}, detail) VALUES (${values}, '[1]')`, notAllowed],
        [`INSERT INTO audit.event (${row}, detail) VALUES (${values}, '7')`, notAllowed],
        [
          `INSERT INTO audit.event (${row.replace('on_behalf', 'tool')}) VALUES (${values.replace("'none'", "'x'")})`,
          '23502',
        ],
        [
          `INSERT INTO audit.event (${row}) VALUES (${values.replace("'none'", `'${words}'`)})`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.event (${row}) VALUES (${values.replace("'claim.view'", `'${words}'`)})`,
          noSuchRow,
        ],
        [
          `INSERT INTO audit.event (${row}) VALUES (${values.replace("'done'", `'${words}'`)})`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.event_record (event_id, position, firm_id, record_type, record_identifier)
           VALUES (uuidv7(), 1, '${firmA}', '${words}', gen_random_uuid())`,
          noSuchRow,
        ],
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, subject_id, state)
           VALUES ('${firmA}', gen_random_uuid(), 'role', gen_random_uuid(), '${words}')`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.event_record (event_id, position, firm_id, record_type, record_identifier)
           VALUES (uuidv7(), 0, '${firmA}', 'account', gen_random_uuid())`,
          notAllowed,
        ],
        // An erased subject keeps its identifier and loses its key, and only then.
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, subject_id, state, erased_at)
           VALUES ('${firmA}', gen_random_uuid(), 'role', gen_random_uuid(), 'retained', now())`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, state)
           VALUES ('${firmA}', gen_random_uuid(), 'role', 'current')`,
          notAllowed,
        ],
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, state, erased_at)
           VALUES ('${firmA}', gen_random_uuid(), 'role', 'retained', now())`,
          1,
        ],
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, subject_id, state)
           VALUES ('${firmA}', gen_random_uuid(), '${words}', gen_random_uuid(), 'current')`,
          noSuchRow,
        ],
        // One identifier names one subject.
        [
          `INSERT INTO audit.identity_record (firm_id, internal_identifier, subject_type, subject_id, state)
           VALUES ('${firmA}', '${claim}', 'role', gen_random_uuid(), 'current'),
                  ('${firmA}', '${claim}', 'role', gen_random_uuid(), 'current')`,
          '23505',
        ],
        [`INSERT INTO audit.event (${row}) VALUES (${values})`, 1],
      ] as const) {
        assert.equal(await attempt(client, statement), code, statement);
      }
    });
  });

  // The further values: keys of the action's list, and values that hold no space.
  const listed: Given = { action: 'claim.list', outcome: 'done' };
  const detail = {
    filter: 'patient_name',
    count: 12,
    kinds: ['claim', 'payment_line', 7, true, null],
    found: false,
    since: '2026-12-26T03:04:05.678+00:00',
  };
  const kept = await eventOf(
    await appended(everywhere, { ...listed, detail: JSON.stringify(detail) }),
  );
  assert.deepEqual(kept.detail, detail);
  // What a value may be is the check of the column.
  for (const wrong of [
    '{"filter": "Ann Example"}',
    '{"filter": ""}',
    `{"filter": "${'x'.repeat(65)}"}`,
    '{"filter": "a\\nb"}',
    '{"filter": {"name": "x"}}',
    '{"kinds": [["claim"]]}',
    '{"kinds": [{"name": "x"}]}',
    '{"kinds": ["two words"]}',
    `{"kinds": ${JSON.stringify(Array.from({ length: 101 }, () => 1))}}`,
  ]) {
    assert.equal(await refusal(everywhere, { ...listed, detail: wrong }), notAllowed, wrong);
  }
  // Under which names: the function, from the list of the action.
  for (const wrong of [
    '{"name": "x"}',
    '{"filter": "x", "name": 1}',
    '["filter"]',
    '"filter"',
    '7',
  ]) {
    assert.equal(await refusal(everywhere, { ...listed, detail: wrong }), notAValue, wrong);
  }
  // Nor are they a place for bulk: three lists of 100 texts, each of them allowed alone.
  const bulk = Array.from({ length: 100 }, () => 'x'.repeat(64));
  assert.equal(
    await refusal(everywhere, { ...listed, detail: JSON.stringify({ kinds: bulk }) }),
    'written',
  );
  assert.equal(
    await refusal(everywhere, {
      ...listed,
      detail: JSON.stringify({ kinds: bulk, filter: bulk, since: bulk }),
    }),
    notAllowed,
  );
  // A number is a whole one that every language writes in the same bytes, alone or in a list.
  for (const number of [
    '1.5',
    '-0.5',
    '9007199254740992',
    '-9007199254740992',
    '9007199254740991.5',
    '1e400',
    '-1e400',
    '1e-400',
  ]) {
    for (const wrong of [
      `{"count": ${number}}`,
      `{"kinds": [${number}]}`,
      `{"count": 1, "kinds": ["claim", null, 7, ${number}, true]}`,
    ]) {
      assert.equal(await refusal(everywhere, { ...listed, detail: wrong }), notAllowed, wrong);
    }
  }
  for (const number of ['9007199254740991', '-9007199254740991', '0', '12', '12.0']) {
    for (const right of [`{"count": ${number}}`, `{"kinds": [${number}, "claim"]}`]) {
      assert.equal(await refusal(everywhere, { ...listed, detail: right }), 'written', right);
    }
  }
  // The list of another action does not open a key.
  assert.equal(await refusal(everywhere, { ...base, detail: '{"filter": "x"}' }), notAValue);
});

test('audit: a subject is named by one random identifier, the same each time [FR-P3-039]', async () => {
  const subject = uuid('91');
  const given: Given = { ...base, practice: a1, record_type: 'claim', record: subject };
  const first = await eventOf(await appended(everywhere, given));
  const second = await eventOf(await appended(inOne, given));
  const identifier = first.record_identifier as string;
  assert.equal(second.record_identifier, identifier);
  // Random, and not the key of the subject.
  assert.match(identifier, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/);
  assert.notEqual(identifier, subject);
  assert.notEqual(first.actor_identifier, admin);
  assert.notEqual(first.practice_identifier, a1);
  assert.notEqual(first.actor_identifier, second.actor_identifier);
  // The same key in another firm is another subject.
  const elsewhere = await eventOf(
    await appended({ firm: firmB, account: adminB, all: true }, { ...given, practice: b1 }),
  );
  assert.notEqual(elsewhere.record_identifier, identifier);
  // The same key as another type is another subject.
  const asRole = await eventOf(
    await appended(everywhere, { ...base, record_type: 'role', record: subject }),
  );
  assert.notEqual(asRole.record_identifier, identifier);
  assert.deepEqual(
    await read(
      `SELECT firm_id, practice_id, subject_type, state, erased_at FROM audit.identity_record
        WHERE subject_id = $1 ORDER BY firm_id, subject_type`,
      [subject],
    ),
    [
      { firm_id: firmA, practice_id: a1, subject_type: 'claim', state: 'current', erased_at: null },
      {
        firm_id: firmA,
        practice_id: null,
        subject_type: 'role',
        state: 'current',
        erased_at: null,
      },
      { firm_id: firmB, practice_id: b1, subject_type: 'claim', state: 'current', erased_at: null },
    ],
  );

  // A subject of the firm is of no practice, under whichever practice it is first named.
  const person = uuid('94');
  await appended(everywhere, { ...base, practice: a1, record_type: 'account', record: person });
  await appended(everywhere, {
    ...base,
    records: JSON.stringify([{ type: 'role', id: uuid('95'), practice: a1 }]),
  });
  assert.deepEqual(
    await read(
      `SELECT subject_type, practice_id FROM audit.identity_record
        WHERE subject_id IN ($1, $2) ORDER BY 1`,
      [person, uuid('95')],
    ),
    [
      { subject_type: 'account', practice_id: null },
      { subject_type: 'role', practice_id: null },
    ],
  );

  // Two calls that name the same new subjects in another order both end, with the same
  // identifiers: neither waits for the other in a ring.
  for (let round = 0; round < 3; round += 1) {
    const claims = Array.from({ length: 25 }, (_, index) => ({
      type: 'claim',
      id: uuid(String(index).padStart(2, '0')).replace('0193a000', `0193a0f${String(round)}`),
      patient: uuid(String(40 + ((index * 7) % 25))),
    }));
    const listed: Given = { action: 'claim.list', outcome: 'done', practice: a1 };
    const [forward, backward] = await Promise.all([
      appended(everywhere, { ...listed, records: JSON.stringify(claims) }),
      appended(inOne, { ...listed, records: JSON.stringify([...claims].reverse()) }),
    ]);
    const of = async (event: string): Promise<unknown[]> =>
      (
        await read(
          'SELECT record_identifier FROM audit.event_record WHERE event_id = $1 ORDER BY position',
          [event],
        )
      ).map((row) => row.record_identifier);
    assert.deepEqual(await of(forward), (await of(backward)).reverse());
  }

  // Two transactions that name a new subject at once end with one identifier.
  const fresh = uuid('92');
  const twice: Given = { ...base, practice: a1, record_type: 'claim', record: fresh };
  await asApplication(async (one) => {
    await asApplication(async (two) => {
      await one.query('BEGIN');
      await one.query(opens(everywhere));
      const { rows: mine } = await one.query<{ id: string }>(call({ ...twice, session }));
      await two.query('BEGIN');
      await two.query(opens(everywhere));
      const theirs = two.query<{ id: string }>(call({ ...twice, session }));
      await new Promise((done) => setTimeout(done, 100));
      await one.query('COMMIT');
      const { rows } = await theirs;
      await two.query('COMMIT');
      const [left, right] = [await eventOf(mine[0]?.id ?? ''), await eventOf(rows[0]?.id ?? '')];
      assert.equal(left.record_identifier, right.record_identifier);
    });
  });
  assert.equal(
    (await read('SELECT FROM audit.identity_record WHERE subject_id = $1', [fresh])).length,
    1,
  );
});

test('audit: an event that cannot be written fails its transaction, and a rollback takes it away [FR-P3-004]', async () => {
  const count = async (): Promise<number> =>
    Number((await read('SELECT count(*) AS events FROM audit.event'))[0]?.events);
  const [before, waiting] = [
    await count(),
    (await read('SELECT FROM audit.event_unsealed')).length,
  ];
  await asApplication(async (client) => {
    // The act is undone: its event goes with it.
    await client.query('BEGIN');
    await client.query(opens(everywhere));
    await client.query(
      call({ ...base, session, practice: a1, record_type: 'claim', record: uuid('93') }),
    );
    await client.query('ROLLBACK');
    // The event is refused: nothing else of the transaction can be kept.
    await client.query('BEGIN');
    await client.query(opens(everywhere));
    await assert.rejects(client.query(call({ ...base, session, action: 'claim.forget' })), {
      code: noSuchRow,
    });
    await assert.rejects(client.query('SELECT 1'), { code: '25P02' });
    await assert.rejects(
      client.query('COMMIT').then(({ command }) => {
        assert.equal(command, 'COMMIT');
      }),
    );
  });
  assert.equal(await count(), before);
  assert.equal((await read('SELECT FROM audit.event_unsealed')).length, waiting);
  assert.deepEqual(
    await read('SELECT FROM audit.identity_record WHERE subject_id = $1', [uuid('93')]),
    [],
  );
});

test('audit: no login and not the audit owner changes or removes an event [FR-P3-005]', async () => {
  const id = await appended(everywhere, base);
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await connected(server.url(name, role), async (client) => {
      await client.query('BEGIN READ WRITE');
      await client.query(opens(everywhere));
      for (const table of [...firmTables, ...lists]) {
        const isList = lists.includes(table) && role === 'rcm_application';
        assert.equal(
          typeof (await attempt(client, `SELECT FROM audit.${table}`)),
          isList ? 'number' : 'string',
          `${role} reads ${table}`,
        );
        for (const statement of [
          `INSERT INTO audit.${table} DEFAULT VALUES`,
          `UPDATE audit.${table} SET ${table === 'event' ? 'outcome' : table === 'event_record' ? 'position' : lists.includes(table) ? 'code' : 'firm_id'} = DEFAULT`,
          `DELETE FROM audit.${table}`,
          `TRUNCATE audit.${table}`,
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
        }
      }
      await client.query('ROLLBACK');
    });
  }
  // Only the application and the logins of the jobs call the function, and nobody its helpers.
  assert.deepEqual(
    await read(
      `SELECT p.proname::text AS function, r.rolname::text AS role
         FROM pg_catalog.pg_proc p, pg_catalog.pg_roles r
        WHERE p.pronamespace = 'platform'::regnamespace AND p.proname LIKE 'audit%'
          AND r.rolname LIKE 'rcm_%' AND r.rolname <> pg_catalog.pg_get_userbyid(p.proowner)
          AND pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
        ORDER BY 1, 2`,
    ),
    ['rcm_application', 'rcm_job_bulk', 'rcm_job_interactive', 'rcm_job_normal'].map((role) => ({
      function: 'audit_append',
      role,
    })),
  );

  // The owner of the function adds, for the firm of the scope, and does nothing else.
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens(everywhere));
      await client.query('SET LOCAL ROLE rcm_owner_audit');
      const row = (firm: string): string =>
        `INSERT INTO audit.event (id, firm_id, occurred_at, on_behalf, action, outcome, part_count)
         VALUES (uuidv7(), '${firm}', now(), 'none', 'claim.view', 'done', 0)`;
      assert.equal(await attempt(client, row(firmA)), 1);
      assert.equal(await attempt(client, row(firmB)), notPermitted);
      for (const [table, columns, values] of [
        [
          'event_record',
          'event_id, position, firm_id, record_type, record_identifier',
          `uuidv7(), 1, $1, 'role', gen_random_uuid()`,
        ],
        ['event_unsealed', 'event_id, firm_id, occurred_at', 'uuidv7(), $1, now()'],
        [
          'identity_record',
          'firm_id, internal_identifier, subject_type, subject_id, state',
          `$1, gen_random_uuid(), 'role', gen_random_uuid(), 'current'`,
        ],
      ] as const) {
        const insert = (firm: string) => ({
          text: `INSERT INTO audit.${table} (${columns}) VALUES (${values})`,
          values: [firm],
        });
        assert.equal(await attempt(client, insert(firmA)), 1, table);
        assert.equal(await attempt(client, insert(firmB)), notPermitted, table);
      }
      for (const table of firmTables) {
        for (const statement of [
          // Not a value it would have to read: the right to change is the one asked.
          `UPDATE audit.${table} SET firm_id = DEFAULT`,
          `DELETE FROM audit.${table}`,
          `TRUNCATE audit.${table}`,
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      }
      assert.equal(await attempt(client, 'SELECT FROM audit.event'), notPermitted);
    });
  });
  assert.equal((await eventOf(id)).outcome, 'done');
});

test('audit: the firm and the actor are those of the scope, whatever the caller says [ADR-002]', async () => {
  // The function says so itself, before the wall of the tables would.
  await assert.rejects(appended(null, base), {
    code: notPermitted,
    message: 'an audit event is written under a scope',
  });
  const mine = await eventOf(await appended(inOne, { ...base, practice: a1 }));
  assert.equal(mine.firm_id, firmA);
  assert.equal(mine.actor_identifier, await identifierOf(firmA, 'account', biller));
  const theirs = await eventOf(
    await appended({ firm: firmB, account: adminB, all: true }, { ...base, practice: b1 }),
  );
  assert.equal(theirs.firm_id, firmB);
  assert.equal(theirs.actor_identifier, await identifierOf(firmB, 'account', adminB));
  // No account in the scope: nobody acted, and nobody is named.
  assert.equal((await eventOf(await appended({ firm: firmA }, base))).actor_identifier, null);

  // A practice: one the scope holds, of the scope's firm.
  assert.equal(await refusal(inOne, { ...base, practice: a2 }), notPermitted);
  assert.equal(await refusal(inOne, { ...base, practice: b1 }), notPermitted);
  assert.equal(await refusal(everywhere, { ...base, practice: b1 }), notPermitted);
  assert.equal(await refusal(everywhere, { ...base, practice: uuid('99') }), notPermitted);
  assert.equal(
    await refusal({ ...inOne, practices: [a1, b1] }, { ...base, practice: b1 }),
    notPermitted,
  );
  assert.equal(await refusal(everywhere, { ...base, practice: a2 }), 'written');
  const part = (practice: string): string =>
    JSON.stringify([{ type: 'claim', id: other, practice }]);
  assert.equal(await refusal(inOne, { ...base, records: part(a2) }), notPermitted);
  assert.equal(await refusal(everywhere, { ...base, records: part(b1) }), notPermitted);
  assert.equal(await refusal(inOne, { ...base, records: part(a1) }), 'written');

  // What is of a practice names its practice; a patient is of a record.
  const record = { record_type: 'claim', record: claim };
  assert.equal(await refusal(everywhere, { ...base, ...record }), notAllowed);
  assert.equal(await refusal(everywhere, { ...base, practice: a1, record: claim }), notAllowed);
  assert.equal(
    await refusal(everywhere, { ...base, practice: a1, record_type: 'claim' }),
    notAllowed,
  );
  assert.equal(await refusal(everywhere, { ...base, practice: a1, patient }), notAllowed);
  assert.equal(
    await refusal(everywhere, { ...base, record_type: 'role', record: claim, patient }),
    notAllowed,
  );
  assert.equal(
    await refusal(everywhere, { ...base, record_type: 'role', record: claim }),
    'written',
  );
  assert.equal(await refusal(everywhere, { ...base, practice: a1, ...record, patient }), 'written');
  // Of the types that come with the tables, an account is of the firm, and a practice and
  // a patient are of a practice.
  const ofType = (type: string): Given => ({ ...base, record_type: type, record: claim });
  assert.equal(await refusal(everywhere, ofType('account')), 'written');
  assert.equal(await refusal(everywhere, ofType('practice')), notAllowed);
  assert.equal(await refusal(everywhere, ofType('patient')), notAllowed);
  // A practice is named under itself, and a patient as the patient of the event: so the
  // scope's hold on practices is not walked around by naming one as a record.
  const asRecord = (type: string, id: string): Given => ({
    ...base,
    practice: a1,
    record_type: type,
    record: id,
  });
  assert.equal(await refusal(inOne, asRecord('practice', a2)), notAllowed);
  assert.equal(await refusal(everywhere, asRecord('practice', b1)), notAllowed);
  assert.equal(await refusal(inOne, asRecord('practice', a1)), 'written');
  assert.equal(await refusal(everywhere, { ...asRecord('patient', claim), patient }), notAllowed);
  assert.equal(await refusal(everywhere, { ...asRecord('patient', patient), patient }), 'written');
  assert.equal(await refusal(everywhere, asRecord('patient', patient)), 'written');
  const asPart = (more: object): Given => ({ ...base, records: JSON.stringify([more]) });
  assert.equal(
    await refusal(everywhere, asPart({ type: 'practice', id: b1, practice: a1 })),
    notAllowed,
  );
  assert.equal(
    await refusal(everywhere, asPart({ type: 'practice', id: a2, practice: a2 })),
    'written',
  );
  assert.equal(
    await refusal(everywhere, asPart({ type: 'patient', id: claim, patient, practice: a1 })),
    notAllowed,
  );
  const loose = (more: object): string => JSON.stringify([{ type: 'claim', id: other, ...more }]);
  assert.equal(await refusal(everywhere, { ...base, records: loose({}) }), notAllowed);
  assert.equal(
    await refusal(everywhere, {
      ...base,
      records: JSON.stringify([{ type: 'role', id: other, patient }]),
    }),
    notAllowed,
  );
  // The practice of the event is the practice of a part that names none.
  const under = await appended(everywhere, { ...base, practice: a1, records: loose({ patient }) });
  assert.deepEqual(
    await read('SELECT practice_id FROM audit.event_record WHERE event_id = $1', [under]),
    [{ practice_id: a1 }],
  );
});

test('audit: a part, a removal and a classification may be of the firm itself, and no other type of a practice [FR-P3-003, FR-P3-004, LD-220]', async () => {
  const ofFirmToo = ['part', 'removal', 'classification'];
  const ofType = (type: string, more: Given = {}): Given => ({
    ...base,
    record_type: type,
    record: uuid('94'),
    ...more,
  });
  for (const type of ofFirmToo) {
    // Under any scope of the firm: which document it is, the function cannot know.
    for (const stated of [everywhere, inOne]) {
      const event = await eventOf(await appended(stated, ofType(type)));
      assert.deepEqual(
        [event.firm_id, event.practice_id, event.practice_identifier, event.record_type],
        [firmA, null, null, type],
      );
      assert.equal(event.record_identifier, await identifierOf(firmA, type, uuid('94')));
    }
    // With a practice as before: one that the scope holds, and of its firm.
    const held = await eventOf(await appended(inOne, ofType(type, { practice: a1 })));
    assert.equal(held.practice_id, a1, type);
    assert.equal(await refusal(inOne, ofType(type, { practice: a2 })), notPermitted, type);
    assert.equal(await refusal(everywhere, ofType(type, { practice: b1 })), notPermitted, type);
    // A patient is always one of a practice, and a further record names its own as before.
    assert.equal(await refusal(everywhere, ofType(type, { patient })), notAllowed, type);
    assert.equal(await refusal(everywhere, { ...base, record_type: type }), notAllowed, type);
    const further = JSON.stringify([{ type, id: uuid('94') }]);
    assert.equal(await refusal(everywhere, { ...base, records: further }), notAllowed, type);
  }

  // The list says it of these three alone, and every other type is held as it was.
  const types = await read(
    `SELECT code, of_practice, of_firm_too FROM audit.record_type ORDER BY code COLLATE "C"`,
  );
  assert.deepEqual(
    types.filter(({ of_firm_too: also }) => also === true).map(({ code }) => code),
    ofFirmToo.toSorted(),
  );
  for (const { code, of_practice: ofPractice, of_firm_too: also } of types) {
    assert.equal(typeof also, 'boolean');
    assert.equal(
      await refusal(everywhere, ofType(String(code))),
      ofPractice === true && also === false ? notAllowed : 'written',
      String(code),
    );
  }
  const refusedStill = types.filter((row) => row.of_practice === true && row.of_firm_too === false);
  assert.deepEqual(
    refusedStill.map(({ code }) => code),
    ['claim', 'patient', 'practice', 'upload'],
  );
  // What a release adds is not of the firm until it says so.
  assert.deepEqual(
    await read(
      `SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, NULL) AS type,
              a.attnotnull AS required, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS otherwise
         FROM pg_catalog.pg_attribute a
         LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'audit.record_type'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
    ),
    [
      { name: 'code', type: 'text', required: true, otherwise: null },
      { name: 'of_practice', type: 'boolean', required: true, otherwise: null },
      { name: 'of_firm_too', type: 'boolean', required: true, otherwise: 'false' },
    ],
  );
});

test('audit: a record of another firm that is named without a practice tells nothing of that firm [FR-P2-001, FR-P3-039, ADR-002, LD-220]', async () => {
  // Known in the second firm, under an identifier of its own.
  const ofB = uuid('95');
  const inB: Stated = { firm: firmB, account: adminB, all: true, session };
  for (const [type, known, unknown] of [
    ['account', adminB, uuid('96')],
    ['part', ofB, uuid('97')],
  ] as const) {
    await appended(inB, {
      ...base,
      record_type: type,
      record: known,
      ...(type === 'part' && { practice: b1 }),
    });
    const its = `SELECT * FROM audit.identity_record WHERE firm_id = $1 ORDER BY id`;
    const before = await read(its, [firmB]);

    // The one that the second firm has and one that nobody has leave the same event.
    const [there, nowhere] = [
      await eventOf(await appended(everywhere, { ...base, record_type: type, record: known })),
      await eventOf(await appended(everywhere, { ...base, record_type: type, record: unknown })),
    ];
    const rest = ({ id, occurred_at, record_identifier, ...columns }: Row): Row => {
      assert.ok(id !== undefined && occurred_at !== undefined && record_identifier !== null);
      return columns;
    };
    assert.deepEqual(rest(there), rest(nowhere));
    assert.deepEqual([there.firm_id, there.practice_id], [firmA, null]);
    // No column holds what the row of the second firm says, and that row is as it was.
    const values = Object.values(there).map(String);
    const theirs = before.filter(({ subject_type: of }) => of === type);
    assert.ok(theirs.some(({ subject_id: of }) => of === known));
    for (const { id, internal_identifier: identifier } of theirs) {
      for (const one of [id, identifier, known, firmB, b1]) {
        assert.equal(values.includes(String(one)), false, type);
      }
    }
    assert.deepEqual(await read(its, [firmB]), before);
    // What the first firm keeps of it: that it named this key, of no practice.
    assert.deepEqual(
      await read(
        `SELECT internal_identifier, practice_id, state FROM audit.identity_record
          WHERE firm_id = $1 AND subject_type = $2 AND subject_id = $3`,
        [firmA, type, known],
      ),
      [{ internal_identifier: there.record_identifier, practice_id: null, state: 'current' }],
    );
  }
});

test('audit: the function differs from the one before it in one condition alone [FR-P3-005, ADR-041, LD-220]', () => {
  const files = readMigrations(join(packageFolder, 'migrations'));
  /** The statements of a file, line by line and without what only tells of them. */
  const linesOf = (ending: string): string[] => {
    const file = files.find(({ name: one }) => one.endsWith(ending));
    assert.ok(file?.up, ending);
    return file.up.split('\n').filter((line) => line.trim() !== '' && !/^\s*--/.test(line));
  };
  const was = linesOf('_audit_append_actor_roles.sql');
  const is = linesOf('_audit_append_record_of_firm.sql');
  const condition = 'WHERE t.code = audit_append.record_type AND t.of_practice';
  const at = was.findIndex((line) => line.includes(condition));
  assert.equal(was[at]?.trim(), `${condition})) THEN`);
  assert.equal(is[at]?.trim(), `${condition} AND NOT t.of_firm_too)) THEN`);
  assert.deepEqual(is.toSpliced(at, 1), was.toSpliced(at, 1));
});

const notOfTheScope = {
  code: notPermitted,
  message: 'the job or the session is not one of the scope',
};

test('audit: an event of a job names the job, and its person without a session [FR-P3-044, FR-P3-163, ADR-014, LD-200]', async () => {
  const ofJob: Stated = { ...inOne, kind: 'job', purpose: 'claim.work' };
  const id = await appended(ofJob, {
    ...base,
    practice: a1,
    record_type: 'claim',
    record: claim,
    job: jobOfBiller,
  });
  const event = await eventOf(id);
  assert.deepEqual(
    [event.job_id, event.session_id, event.firm_id, event.on_behalf, event.outcome],
    [jobOfBiller, null, firmA, 'none', 'done'],
  );
  assert.equal(event.actor_identifier, await identifierOf(firmA, 'account', biller));
  // It waits for its seal as every event does.
  assert.deepEqual(
    await read('SELECT firm_id, occurred_at FROM audit.event_unsealed WHERE event_id = $1', [id]),
    [{ firm_id: firmA, occurred_at: event.occurred_at }],
  );
  // Any job of the same person: which of them runs is for the data package to say.
  const next = await eventOf(await appended(ofJob, { ...base, job: nextOfBiller }));
  assert.equal(next.job_id, nextOfBiller);
  // The practice is asked for as before.
  assert.equal(await refusal(ofJob, { ...base, practice: a2, job: jobOfBiller }), notPermitted);
  // A job that has ended is still whose it was.
  server.sql(
    name,
    `UPDATE identity.job SET state = 'failed', finished_at = now() WHERE id = '${nextOfBiller}'`,
  );
  assert.equal(await refusal(ofJob, { ...base, job: nextOfBiller }), 'written');
});

test('audit: under a job, no job, a job of another and a session are refused alike [FR-P2-001, ADR-002, LD-200]', async () => {
  const ofJob: Stated = { ...inOne, kind: 'job', purpose: 'claim.work' };
  // A name that the refused calls would be the first to use.
  const fresh: Given = { ...base, practice: a1, record_type: 'claim', record: uuid('75') };
  const before = await rowsHeld();
  for (const [what, stated, given] of [
    ['no job', ofJob, {}],
    ['a job of another firm', ofJob, { job: jobOfB }],
    ['a job of another person', ofJob, { job: jobOfAdmin }],
    ['a job that is not there', ofJob, { job: uuid('76') }],
    ['a session', ofJob, { job: jobOfBiller, session }],
    ['a session and no job', ofJob, { session }],
    ['the person of the job under another firm', { ...ofJob, firm: firmB }, { job: jobOfBiller }],
    ['a scope of nobody', { ...ofJob, account: null }, { job: jobOfBiller }],
  ] as [string, Stated, Given][]) {
    await assert.rejects(appended(stated, { ...fresh, ...given }), notOfTheScope, what);
  }
  assert.equal(await rowsHeld(), before);
  // No job has a person of another firm: the table does not take one.
  assert.throws(
    () => server.sql(name, jobRow(uuid('77'), firmB, biller)),
    /violates foreign key constraint "job_started_by"/,
  );
});

test('audit: a job is named under a job only, and nothing is written under the platform [FR-P3-044, LD-200]', async () => {
  const before = await rowsHeld();
  for (const kind of kinds.filter((one) => one !== 'job')) {
    await assert.rejects(
      appended({ ...inOne, kind }, { ...base, job: jobOfBiller }),
      notOfTheScope,
      kind,
    );
  }
  // Of a run for a firm, whatever it says of a job or a session.
  const run: Stated = { firm: firmA, kind: 'platform', origin: 'platform', all: true };
  for (const given of [{}, { session }, { job: jobOfBiller }] as Given[]) {
    await assert.rejects(appended(run, { ...base, ...given }), notOfTheScope);
  }
  assert.equal(await rowsHeld(), before);
  for (const kind of kinds.filter((one) => !['job', 'platform'].includes(one))) {
    // Of a link it is nobody's: that scope has no session.
    const its = isOfAPerson(kind) ? session : null;
    const event = await eventOf(
      await appended({ ...inOne, kind, session: its }, { ...base, session: its }),
    );
    assert.deepEqual([event.job_id, event.session_id], [null, its], kind);
  }
});

test('audit: an event of a person names the session of the scope, and any other or none is refused [FR-P3-004, ADR-002, LD-214]', async () => {
  const [ofBiller, nextOfThem] = [uuid('e2'), uuid('e3')];
  // A name that the refused calls would be the first to use.
  const fresh: Given = { ...base, practice: a1, record_type: 'claim', record: uuid('78') };
  const before = await rowsHeld();
  for (const kind of kinds) {
    const own = isOfAPerson(kind) ? ofBiller : null;
    if (['job', 'platform'].includes(kind)) continue;
    for (const [what, given] of [
      ['another of the same person', nextOfThem],
      ['one of another person', session],
      ['one that is nowhere', randomUUID()],
      ['nobody', '00000000-0000-0000-0000-000000000000'],
      ...(own === null ? [] : [['none', null] as const]),
    ] as const) {
      await assert.rejects(
        appended({ ...inOne, kind, session: own }, { ...fresh, session: given }),
        notOfTheScope,
        `${kind}: ${what}`,
      );
    }
  }
  // Not named at all is none.
  await assert.rejects(
    asApplication((client) =>
      inTransaction(client, async () => {
        await client.query(opens({ ...inOne, session: ofBiller }));
        await client.query(call(fresh));
      }),
    ),
    notOfTheScope,
  );
  assert.equal(await rowsHeld(), before, 'nothing was written');
  const id = await appended({ ...inOne, session: ofBiller }, { ...fresh, session: ofBiller });
  assert.equal((await eventOf(id)).session_id, ofBiller);
});

/** What a superuser does after the scope was opened and before its event is written. */
type Prepared = (client: Client) => Promise<unknown>;
const run =
  (...statements: string[]): Prepared =>
  async (client) => {
    for (const statement of statements) await client.query(statement);
  };
const ofBiller = (role: string, state?: string): string => grantRow(firmA, biller, role, state);

/**
 * The roles in an event that is written in the transaction of what comes before it. All of it is
 * rolled back. The function runs with the rights of its owner here too, and under its policies.
 */
const rolesOf = (stated: Stated, given: Given, prepared: Prepared): Promise<unknown> =>
  asSuperuser((client) =>
    inTransaction(client, async () => {
      const { rows: scope } = await client.query<{ session: string | null }>(opens(stated));
      await prepared(client);
      return rolesNow(client, scope[0]?.session ? { session: scope[0].session, ...given } : given);
    }),
  );
async function rolesNow(client: Client, given: Given): Promise<unknown> {
  const { rows } = await client.query<{ id: string }>(call(given));
  const written = await client.query<{ roles: unknown }>(
    'SELECT actor_roles AS roles FROM audit.event WHERE id = $1',
    [rows[0]?.id],
  );
  assert.equal(written.rows.length, 1, 'the event is written');
  return written.rows[0]?.roles;
}

test('audit: an event names the roles that its person holds, sorted and each once, and none is empty [FR-P3-003, LD-219]', async () => {
  // As the application writes it, for a person with one role and for one with none.
  assert.deepEqual((await eventOf(await appended(everywhere, base))).actor_roles, [
    'firm_administrator',
  ]);
  assert.equal((await eventOf(await appended(inOne, base))).actor_roles, null);
  // For a scope of nobody, though the firm has a person with a role.
  assert.equal((await eventOf(await appended({ firm: firmA }, base))).actor_roles, null);

  // Given in another order; one was ended and given again, and one stands there twice.
  assert.deepEqual(
    await rolesOf(
      inOne,
      base,
      run(
        ofBiller('team_lead'),
        ofBiller('poster', 'ended'),
        ofBiller('biller'),
        ofBiller('poster'),
        ofBiller('team_lead'),
      ),
    ),
    ['biller', 'poster', 'team_lead'],
  );
  // By the code as it is written, whatever the language of the database: there an underscore
  // may count for nothing, and `ab` would come first.
  assert.deepEqual(
    await rolesOf(
      inOne,
      base,
      run(
        `INSERT INTO identity.role_key (code, side) VALUES ('ab', 'firm'), ('a_c', 'firm')`,
        ofBiller('ab'),
        ofBiller('a_c'),
      ),
    ),
    ['a_c', 'ab'],
  );
  // More than any person holds, each as long as a code may be. By hand: a letter and 39 more.
  const letters = 'abcdefghijklmn'.split('');
  const long = letters.map((letter) => letter + '_'.repeat(39));
  assert.deepEqual(
    await rolesOf(
      inOne,
      base,
      run(
        ...[...long]
          .reverse()
          .flatMap((code) => [
            `INSERT INTO identity.role_key (code, side) VALUES ('${code}', 'firm')`,
            ofBiller(code),
          ]),
      ),
    ),
    long,
  );
  // Every kind of a person, and the agent that works for one.
  for (const kind of kinds.filter(isOfAPerson)) {
    assert.deepEqual(
      await rolesOf({ ...inOne, kind }, base, run(ofBiller('biller'))),
      ['biller'],
      kind,
    );
  }
  assert.deepEqual(await rolesOf({ ...inOne, origin: 'agent' }, base, run(ofBiller('biller'))), [
    'biller',
  ]);
});

test('audit: a role that has ended is not named, and the roles are those of the moment of the event [FR-P3-003, LD-219]', async () => {
  assert.equal(await rolesOf(inOne, base, run(ofBiller('biller', 'ended'))), null);
  assert.deepEqual(
    await rolesOf(inOne, base, run(ofBiller('biller', 'ended'), ofBiller('poster'))),
    ['poster'],
  );
  // Ended and given in the transaction of the event, before it and between two of them.
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query(opens({ ...everywhere, session }));
      const given = { ...base, session };
      assert.deepEqual(await rolesNow(client, given), ['firm_administrator']);
      await client.query(grantRow(firmA, admin, 'poster'));
      assert.deepEqual(await rolesNow(client, given), ['firm_administrator', 'poster']);
      await client.query(
        `UPDATE identity.role_grant SET state = 'ended', ended_at = now()
          WHERE account_id = '${admin}' AND role_code = 'firm_administrator'`,
      );
      assert.deepEqual(await rolesNow(client, given), ['poster']);
    }),
  );
});

test('audit: an event of a job names the roles of the person of the job as they are at its moment [FR-P3-003, FR-P3-163, LD-219]', async () => {
  const ofJob: Stated = { ...inOne, kind: 'job', purpose: 'claim.work' };
  const given = { ...base, job: jobOfBiller };
  assert.equal(await rolesOf(ofJob, given, run()), null);
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query(opens(ofJob));
      await run(ofBiller('poster'), ofBiller('biller'))(client);
      assert.deepEqual(await rolesNow(client, given), ['biller', 'poster']);
      await client.query(
        `UPDATE identity.role_grant SET state = 'ended', ended_at = now()
          WHERE account_id = '${biller}' AND role_code = 'biller'`,
      );
      assert.deepEqual(await rolesNow(client, given), ['poster']);
      // A person who is suspended meanwhile holds what the grants say.
      await client.query(`UPDATE identity.account SET state = 'suspended' WHERE id = '${biller}'`);
      assert.deepEqual(await rolesNow(client, given), ['poster']);
    }),
  );
});

/** The same account under the other firm, which the keys of the table do not let in. */
const abroad = run(
  'SET LOCAL session_replication_role = replica',
  grantRow(firmB, biller, 'team_lead'),
  'SET LOCAL session_replication_role = origin',
);

test('audit: a role of another firm or of another person is never named, by the function and by the wall of its owner [FR-P3-003, FR-P2-001, ADR-002, LD-219]', async () => {
  const both: Prepared = async (client) => {
    await abroad(client);
    await client.query(ofBiller('poster'));
  };
  assert.deepEqual(await rolesOf(inOne, base, both), ['poster']);
  assert.equal(await rolesOf(inOne, base, abroad), null);
  // The function keeps to the firm and to the person itself, with the wall of the table away.
  assert.deepEqual(
    await rolesOf(inOne, base, async (client) => {
      await both(client);
      await client.query('ALTER POLICY rcm_owner_audit_select ON identity.role_grant USING (true)');
    }),
    ['poster'],
  );

  // The owner by itself: under a firm the rows of that firm, and of a row four columns.
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query(opens(inOne));
      await abroad(client);
      await client.query(grantRow(firmB, adminB, 'biller'));
      await client.query('SET LOCAL ROLE rcm_owner_audit');
      const { rows } = await client.query<Row>(
        'SELECT firm_id, account_id, role_code, state FROM identity.role_grant',
      );
      assert.deepEqual(rows, [
        { firm_id: firmA, account_id: admin, role_code: 'firm_administrator', state: 'in_force' },
      ]);
      for (const column of ['id', 'account_kind', 'role_side', 'given_at', 'ended_at', 'version']) {
        const statement = `SELECT ${column} FROM identity.role_grant`;
        assert.equal(await attempt(client, statement), notPermitted, statement);
      }
      for (const statement of [
        `UPDATE identity.role_grant SET state = 'in_force'`,
        'DELETE FROM identity.role_grant',
        'INSERT INTO identity.role_grant DEFAULT VALUES',
      ]) {
        assert.equal(await attempt(client, statement), notPermitted, statement);
      }
    }),
  );
  // And without a scope none.
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query('SET LOCAL ROLE rcm_owner_audit');
      assert.equal(await attempt(client, 'SELECT role_code FROM identity.role_grant'), 0);
    }),
  );
});

test('audit: a function of another owner that writes an event names the roles of the person of the scope [FR-P3-003, ADR-002, LD-219]', async () => {
  const made = run(
    ofBiller('biller'),
    'GRANT EXECUTE ON FUNCTION platform.audit_append TO rcm_owner_files',
    'GRANT CREATE ON SCHEMA files TO rcm_owner_files',
    'SET LOCAL ROLE rcm_owner_files',
    `CREATE FUNCTION files.event_for_test(session uuid) RETURNS uuid
       LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
       AS $$ SELECT platform.audit_append('claim.change', 'done', session => session) $$`,
    'RESET ROLE',
  );
  const roles = await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query(opens({ ...inOne, session }));
      await made(client);
      const { rows } = await client.query<{ id: string }>('SELECT files.event_for_test($1) AS id', [
        session,
      ]);
      const written = await client.query<{ roles: unknown }>(
        'SELECT actor_roles AS roles FROM audit.event WHERE id = $1',
        [rows[0]?.id],
      );
      return written.rows[0]?.roles;
    }),
  );
  assert.deepEqual(roles, ['biller']);
});

/** An argument as PostgreSQL prints one that may be left out. */
const orNone = (argument: string): string =>
  `${argument} DEFAULT NULL::${argument.slice(argument.indexOf(' ') + 1)}`;

test('audit: a caller cannot say which roles, and the arguments are what they were [FR-P3-005, ADR-002, LD-219]', async () => {
  assert.deepEqual(
    await read(
      `SELECT pg_catalog.pg_get_function_arguments(p.oid) AS given, p.prosecdef AS definer,
              pg_catalog.pg_get_userbyid(p.proowner)::text AS owner,
              (SELECT pg_catalog.string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text COLLATE "C")
                 FROM pg_catalog.aclexplode(p.proacl) AS a WHERE a.grantee <> p.proowner) AS execute
         FROM pg_catalog.pg_proc AS p WHERE p.proname = 'audit_append'`,
    ),
    [
      {
        given: [
          'action text, outcome text',
          ...['practice uuid', 'record_type text', 'record uuid', 'patient uuid'].map(orNone),
          ...['page_number integer', 'records jsonb', 'version_before integer'].map(orNone),
          ...['version_after integer', 'content_hash bytea', 'second_person uuid'].map(orNone),
          ...['reason_code text', 'record_count integer', 'detail jsonb'].map(orNone),
          ...['session uuid', 'job uuid', 'source_address inet', 'country text'].map(orNone),
        ].join(', '),
        definer: true,
        owner: 'rcm_owner_audit',
        execute: 'rcm_application,rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      },
    ],
  );
  await asApplication((client) =>
    inTransaction(client, async () => {
      await client.query(opens(everywhere));
      assert.equal(
        await attempt(client, {
          text: `SELECT platform.audit_append('claim.change', 'done', session => $1, actor_roles => '{biller}')`,
          values: [session],
        }),
        '42883',
      );
      assert.equal(
        await attempt(
          client,
          `INSERT INTO audit.event (id, firm_id, occurred_at, on_behalf, action, outcome, part_count, actor_roles)
           VALUES (uuidv7(), '${firmA}', now(), 'none', 'claim.view', 'done', 0, '{biller}')`,
        ),
        notPermitted,
      );
    }),
  );
});
test('audit: a role whose code an event could not hold cannot be given [FR-P3-003, FR-P3-037, LD-219]', async () => {
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      for (const code of [
        '',
        'Biller',
        'two words',
        'biller2',
        'a,b',
        'a-b',
        'é',
        'a'.repeat(41),
      ]) {
        const key = `INSERT INTO identity.role_key (code, side) VALUES ('${code}', 'firm')`;
        assert.equal(await attempt(client, key), notAllowed, code);
        // And a grant names a role of that list.
        assert.equal(await attempt(client, ofBiller(code)), noSuchRow, code);
      }
      assert.equal(
        await attempt(client, `UPDATE identity.role_key SET code = 'Biller' WHERE code = 'biller'`),
        notAllowed,
      );
      // Nor is there a grant without a role, which would be one that no event names.
      assert.equal(await attempt(client, ofBiller('biller').replace(`'biller'`, 'NULL')), '23502');
    }),
  );
});

test('audit: the roles are read once an event, by their index, and without a lock [FR-P3-003, ADR-055, LD-219]', async () => {
  // How often this transaction began to read the table and each of its indexes.
  const begun = `SELECT c.relname::text AS of, pg_catalog.pg_stat_get_xact_numscans(c.oid)::integer AS times
     FROM pg_catalog.pg_class AS c
    WHERE c.relname IN ('role_grant', 'role_grant_account', 'role_grant_pkey') ORDER BY 1`;
  const records = JSON.stringify(Array.from({ length: 100 }, () => ({ type: 'role', id: other })));
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      await client.query(opens(inOne));
      await run(
        `INSERT INTO identity.account (id, firm_id, kind, state)
         SELECT ('0193a000-0000-7000-9000-' || lpad(n::text, 12, '0'))::uuid, '${firmA}', 'firm_user', 'active'
           FROM generate_series(1, 5000) AS n`,
        `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
         SELECT firm_id, id, kind, 'biller', 'firm', 'in_force' FROM identity.account
          WHERE id::text LIKE '0193a000-0000-7000-9000-%'`,
        ofBiller('biller'),
        'ANALYZE identity.role_grant',
      )(client);
      const { rows: before } = await client.query<{ of: string; times: number }>(begun);
      const { rows: scope } = await client.query<{ session: string }>(
        'SELECT platform.scope_session() AS session',
      );
      const its = { session: scope[0]?.session ?? '' };
      assert.deepEqual(
        await rolesNow(client, { ...its, action: 'claim.list', outcome: 'done', records }),
        ['biller'],
      );
      const { rows: after } = await client.query<{ of: string; times: number }>(begun);
      assert.deepEqual(
        after.map(({ of, times }, index) => [of, times - (before[index]?.times ?? 0)]),
        [
          ['role_grant', 0],
          ['role_grant_account', 1],
          ['role_grant_pkey', 0],
        ],
      );
    }),
  );

  // While another transaction ends a role of the person, an event is written with the roles as
  // they were: neither waits for the other, and both are kept.
  await asSuperuser(async (other) => {
    await other.query('BEGIN');
    await other.query(
      `UPDATE identity.role_grant SET state = 'ended', ended_at = now() WHERE account_id = '${admin}'`,
    );
    try {
      await asApplication(async (client) => {
        await client.query(`SET lock_timeout = '2s'`);
        await client.query('BEGIN');
        await client.query(opens(everywhere));
        const write = async (): Promise<string> =>
          (await client.query<{ id: string }>(call({ ...base, session }))).rows[0]?.id ?? '';
        const during = await write();
        await other.query('COMMIT');
        const later = await write();
        await client.query('COMMIT');
        assert.deepEqual((await eventOf(during)).actor_roles, ['firm_administrator']);
        assert.equal((await eventOf(later)).actor_roles, null);
      });
    } finally {
      await other.query('ROLLBACK');
      server.sql(
        name,
        `UPDATE identity.role_grant SET state = 'in_force', ended_at = NULL WHERE account_id = '${admin}'`,
      );
    }
  });
});

test('audit: the roles add at most 0.15 ms to an event, or a quarter of it on a slower machine [LD-219]', async (t) => {
  // The function as it was before the roles, under a name of its own and beside the new one.
  const was = readMigrations(join(packageFolder, 'migrations')).find(({ name: file }) =>
    file.endsWith('_audit_append_session.sql'),
  )?.up;
  assert.ok(was);
  // Nine with the one that the administrator has.
  const roles = Array.from({ length: 8 }, (_, index) => `role_${'abcdefgh'.charAt(index)}`);
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      await client.query(opens(everywhere));
      await client.query('SET LOCAL ROLE rcm_owner_audit');
      await client.query(was.replaceAll('audit_append', 'audit_append_before'));
      await client.query('RESET ROLE');
      for (const role of roles) {
        await client.query(`INSERT INTO identity.role_key (code, side) VALUES ('${role}', 'firm')`);
        await client.query(grantRow(firmA, admin, role));
      }
      // One of each in turn, and each first as often as the other: whatever else the machine does
      // falls on both.
      await client.query(
        `CREATE TEMPORARY TABLE took (turn integer, ms_before float8, ms_now float8) ON COMMIT DROP;
         DO $do$
         DECLARE
           began timestamptz;
           between_them timestamptz;
           ended timestamptz;
         BEGIN
           FOR turn IN 0..1999 LOOP
             began := clock_timestamp();
             IF turn % 2 = 0 THEN
               PERFORM platform.audit_append_before('claim.change', 'done', session => '${session}');
               between_them := clock_timestamp();
               PERFORM platform.audit_append('claim.change', 'done', session => '${session}');
             ELSE
               PERFORM platform.audit_append('claim.change', 'done', session => '${session}');
               between_them := clock_timestamp();
               PERFORM platform.audit_append_before('claim.change', 'done', session => '${session}');
             END IF;
             ended := clock_timestamp();
             INSERT INTO took
             SELECT turn, 1000 * extract(epoch FROM CASE turn % 2 WHEN 0 THEN between_them - began ELSE ended - between_them END),
                    1000 * extract(epoch FROM CASE turn % 2 WHEN 0 THEN ended - between_them ELSE between_them - began END);
           END LOOP;
         END $do$`,
      );
      const median = 'percentile_cont(0.5) WITHIN GROUP';
      const { rows } = await client.query<{ before: number; added: number; least: number }>(
        `SELECT ${median} (ORDER BY ms_before) AS before, ${median} (ORDER BY ms_now - ms_before) AS added,
                (SELECT min(quarter.added)
                   FROM (SELECT ${median} (ORDER BY ms_now - ms_before) AS added
                           FROM took GROUP BY turn / 500) AS quarter) AS least
           FROM took`,
      );
      const [ms] = rows;
      assert.ok(ms);
      t.diagnostic(
        `median of 2000: ${ms.before.toFixed(3)} ms before, and ${ms.added.toFixed(3)} ms more ` +
          `for a person with 9 roles; ${ms.least.toFixed(3)} ms in the quickest 500`,
      );
      // An event cost 0.6 ms where the limit was set. On a slower or busier machine both cost
      // more, and the limit is the same part of the event: a quarter.
      const limit = Math.max(0.15, ms.before / 4);
      assert.ok(ms.least <= limit, `${ms.least.toFixed(3)} ms more, of ${limit.toFixed(3)}`);
      // Both did their work.
      const { rows: written } = await client.query(
        `SELECT cardinality(actor_roles) AS roles, count(*)::integer AS events FROM audit.event
          WHERE occurred_at >= now() GROUP BY 1 ORDER BY 1`,
      );
      assert.deepEqual(written, [
        { roles: 9, events: 2000 },
        { roles: null, events: 2000 },
      ]);
    });
  });
});

test('audit: a call by position that ends with the session is what it was, and only one function has the name [ADR-041, LD-200]', async () => {
  const given = ['claim.change', 'done', ...Array.from({ length: 13 }, () => null), session];
  const id = await asApplication((client) =>
    inTransaction(client, async () => {
      await client.query(opens(everywhere));
      const { rows } = await client.query<{ id: string }>(
        `SELECT platform.audit_append($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) AS id`,
        given,
      );
      return rows[0]?.id;
    }),
  );
  assert.match(String(id), /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    await read(
      `SELECT pronargs AS taken, pronargdefaults AS optional, proargnames[16:17] AS named
         FROM pg_catalog.pg_proc WHERE proname = 'audit_append'`,
    ),
    [{ taken: 19, optional: 17, named: ['session', 'job'] }],
  );
  // With the names of the release before, which knows of no job.
  assert.equal(
    await refusal(everywhere, { ...base, session, source_address: '203.0.113.7', country: 'US' }),
    'written',
  );
});

test('catalogue: the function of audit events that is changed or given away is reported, and so is a wider read of its owner [ADR-005, ADR-041]', async () => {
  const database = server.createDatabase();
  server.sql(database, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  await migrate({
    url: server.url(database, 'rcm_migration'),
    folder: join(packageFolder, 'migrations'),
  });
  const differences = () => catalogueDifferences(server.url(database), undefined, null);
  assert.deepEqual(await differences(), []);
  server.sql(
    database,
    `DO $do$ BEGIN
       EXECUTE replace(pg_get_functiondef('platform.audit_append'::regproc),
                       $$WHEN 'platform' THEN false$$, $$WHEN 'platform' THEN true$$);
     END $do$;
     ALTER POLICY rcm_owner_audit_select ON identity.role_grant USING (true);
     GRANT SELECT (id) ON identity.role_grant TO rcm_owner_audit;
     GRANT EXECUTE ON FUNCTION platform.audit_append TO rcm_emergency;
     GRANT SELECT (purpose) ON identity.job TO rcm_owner_audit;`,
  );
  const id =
    'platform.audit_append(text,text,uuid,text,uuid,uuid,integer,jsonb,integer,integer,bytea,uuid,text,integer,jsonb,uuid,uuid,inet,text)';
  assert.deepEqual(await differences(), [
    'identity.job: rcm_owner_audit SELECT(purpose) is held and not declared',
    'identity.role_grant: rcm_owner_audit SELECT(id) is held and not declared',
    'identity.role_grant: the policy rcm_owner_audit_select differs from the generated one',
    `${id}: its definition is not the one in function-bodies.json`,
    `${id}: rcm_emergency may execute it, and functions.ts does not say so`,
  ]);
});
