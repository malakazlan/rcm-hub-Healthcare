import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { roleDifferences } from './check-roles.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { rowsOf, waitingFor } from './test-support/queue.ts';

const server = startServer();
after(() => {
  server.stop();
});

const jobLogins = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];
const newLogins = ['rcm_queue', ...jobLogins];

/** What the process that hands steps out may execute. Written by hand, as every list here. */
const ofTheTaker = [
  'queue.job_settle(integer)',
  'queue.platform_job_settle(integer)',
  'queue.sweep(integer)',
  'queue.take(text,text,text[],integer,integer)',
];
const appends =
  'platform.audit_append(text,text,uuid,text,uuid,uuid,integer,jsonb,integer,integer,bytea,uuid,text,integer,jsonb,uuid,uuid,inet,text)';
const enqueues = 'queue.enqueue(uuid,text,text,uuid,timestamp with time zone,smallint)';
const readers = [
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
];
const dates = [
  'platform.firm_midnight(date)',
  'platform.firm_today()',
  'platform.local_date(text,timestamp with time zone)',
  'platform.local_instant(text,date,time without time zone)',
];
/** What keeps a notice for its readers: an act raises it, or the step of a job. */
const raises = 'platform.notice_raise(text,uuid,text,uuid,integer,date,text)';
const ofAJob = [
  appends,
  ...dates,
  raises,
  ...readers,
  'platform.scope_begin_step(uuid,bytea)',
  enqueues,
  'queue.extend(uuid[],bytea[])',
  'queue.job_stop(uuid,bytea)',
  'queue.step_fail(uuid,bytea)',
  'queue.step_finish(uuid,bytea)',
  'queue.step_retry(uuid,bytea,integer,boolean)',
];
/** The check of a received file, whose step kind is registered to one of the logins. */
const ofTheCheck = [
  'files.check_begin(uuid)',
  'files.check_fail(uuid,text)',
  'files.check_object(uuid)',
  'files.check_refuse(uuid,text)',
  'files.check_seal(uuid,text,jsonb)',
  'files.check_wait(uuid,text)',
  'files.object_record(uuid,uuid,uuid,bigint,bytea,uuid)',
];
/** The reading of a document, by the same login. */
const ofTheReading = [
  'files.read_begin(uuid)',
  'files.read_fail(uuid,text)',
  'files.read_object(uuid)',
  'files.read_store(uuid,jsonb)',
  'files.text_object_record(uuid,uuid,uuid,bigint,bytea,uuid)',
];
/** The proposal of a document's kind, by the login of the steps that read documents. */
const ofTheReader = ['files.kind_propose(uuid,text,numeric)'];
const asked = [
  'platform.answering_version(text,date,date)',
  'platform.holiday_day(text,date[],date)',
];
/** What a person does with sessions. */
const ofSessions = [
  'platform.session_end(uuid)',
  'platform.sessions_end_of(uuid)',
  'platform.sessions_of_self()',
];
/** What a person does with the notices told to them. */
const ofNotices = [
  'platform.notice_open_of_self(uuid)',
  'platform.notices_of_self(uuid,integer)',
  'platform.notices_unopened_of_self()',
];
/** What an administrator does with who holds which role. */
const ofRoles = ['platform.role_end(uuid,text)', 'platform.role_give(uuid,text)'];
/** What an administrator does with whom the firm invites. */
const ofInvitations = [
  'platform.invitation_again(uuid)',
  'platform.invitation_make(text,text)',
  'platform.invitation_revoke(uuid)',
];
/** What an administrator does with who may see which practice. */
const ofAssignments = [
  'platform.practice_assign(uuid,uuid)',
  'platform.practice_unassign(uuid,uuid)',
  'platform.practices_assign_all(uuid)',
  'platform.practices_unassign_all(uuid)',
];
const mayExecute: Record<string, string[]> = {
  rcm_migration: ['platform.scope_key_renew()'],
  rcm_application: [
    'files.erasure_due()',
    'files.file_give_up(uuid,uuid,text)',
    'files.flag_resolve(uuid,text)',
    'files.flags_of(uuid,uuid)',
    'files.hold_set(text,uuid,uuid,text)',
    'files.holds_of(uuid,uuid,integer)',
    'files.kind_decide(uuid,text,text)',
    'files.mask_confirm(uuid,uuid,uuid)',
    'files.mask_correct(uuid,uuid,uuid,boolean,jsonb)',
    'files.mask_enlarge(uuid,uuid,uuid,boolean,jsonb)',
    'files.mask_mark(uuid,uuid,text,boolean,jsonb)',
    'files.masks_of(uuid,uuid)',
    'files.page_keep_masked(uuid,integer,uuid,bytea)',
    'files.page_open(uuid)',
    'files.part_download(uuid)',
    'files.part_open(uuid)',
    'files.part_remove(uuid,integer,text)',
    'files.part_restore(uuid)',
    'files.parts_count(uuid,text[],text[])',
    'files.parts_list(uuid,text[],text[],uuid,integer)',
    'files.read_release(uuid)',
    'files.receive_file(uuid,uuid,uuid,bytea,bytea,bigint,text)',
    'files.removals_of(uuid,integer)',
    'files.retention_lengthen(text,integer)',
    'files.retention_versions(text)',
    'files.retention_years(uuid,text)',
    'files.ticket_issue(uuid,bytea,bytea,interval)',
    'files.ticket_take(uuid,bytea)',
    'files.upload_bytes_awaited()',
    appends,
    ...dates,
    ...readers,
    ...asked,
    'platform.scope_begin(text)',
    ...ofSessions,
    raises,
    ...ofNotices,
    ...ofAssignments,
    ...ofRoles,
    ...ofInvitations,
    enqueues,
    'queue.job_open(text,boolean,uuid[],text,text,uuid,timestamp with time zone,smallint)',
  ],
  rcm_resolve: ['platform.session_resolve(text,text,boolean)'],
  rcm_sign_in: [
    'platform.challenge_keep(text,text,text)',
    'platform.session_open(text,bigint,boolean,text,text,inet,text)',
    'platform.sign_in_begin(text,text,text)',
    'platform.sign_in_failed(text,text,inet)',
  ],
  rcm_emergency: [...dates, ...readers, ...asked, ...ofSessions],
  rcm_queue: ofTheTaker,
  rcm_job_interactive: ofAJob,
  rcm_job_normal: [...ofTheCheck, ...ofTheReader, ...ofTheReading, ...ofAJob],
  rcm_job_bulk: ofAJob,
};

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firm, practice, person, subject] = [uuid('0a'), uuid('a1'), uuid('c1'), uuid('51')];
/** A kind for each word that a step of a firm can have. The one of the import has no login yet. */
const kindOf = (word: string): string => `sample.${word}`;
const words = ['job_interactive', 'job_normal', 'job_bulk', 'import'];

let database: string;
/** The same, where the logins that may not open a step hold the right to call the opener. */
let granted: string;
before(async () => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  const kinds = words.map((word) => {
    const itsClass = word === 'import' ? word : 'normal';
    return `('${kindOf(word)}', 'firm', '${itsClass}', 'none', '${word}', 5, 3, 'job', 'sample.page', 'page_key', 'a1b2c3d')`;
  });
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state) VALUES ('${practice}', '${firm}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firm}', '${person}', true, NULL, 'in_force');
     INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                                  purpose_from, owner_table, owner_key, release) VALUES ${kinds.join(', ')}`,
  );
  granted = `${database}_granted`;
  server.sql('postgres', `CREATE DATABASE ${granted} TEMPLATE ${database}`);
  // A copy has all but the rights on the database itself.
  server.sql(granted, renderBootstrap(owners, logins));
  server.sql(
    granted,
    `GRANT EXECUTE ON FUNCTION platform.scope_begin_step TO rcm_application, rcm_queue;
     GRANT USAGE ON SCHEMA platform TO rcm_queue;`,
  );
});

/** The logins connect themselves: nobody takes their name. */
const as = <T>(login: string, on: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(on, login), work);

interface Leased {
  step: string;
  job: string;
  token: Buffer;
}
let leases = 0;
/** A job of the person with one step of a kind, whose lease is out. The rows are a superuser's. */
function leased(on: string, word: string): Leased {
  leases += 1;
  const token = createHash('sha256')
    .update(`an invented lease ${String(leases)}`)
    .digest();
  const [step = '', job = ''] = server
    .sql(
      on,
      `WITH job AS (
         INSERT INTO identity.job
           (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
         VALUES ('${firm}', '${person}', 'sample.run_notes', true, 0, true, 'queued') RETURNING id
       ), step AS (
         INSERT INTO queue.step
           (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key, priority,
            due_at, crashes, failures, max_crashes, max_failures, state, lease_until, lease_hash)
         SELECT '${firm}', id, '${word === 'import' ? word : 'normal'}', 'none', '${kindOf(word)}', 'sample',
                '${subject}', sha256(uuid_send(uuidv7())), 5, now(), 1, 0, 5, 3, 'ready',
                now() + interval '90 seconds', sha256('\\x${token.toString('hex')}') FROM job RETURNING id
       ) SELECT step.id, job.id FROM step, job`,
    )
    .split('|');
  return { step, job, token };
}
const standing = (on: string, { step, job }: Leased): unknown => [
  rowsOf(server, on, `SELECT * FROM queue.step WHERE id = '${step}'`),
  rowsOf(server, on, `SELECT * FROM identity.job WHERE id = '${job}'`),
];

const opening = ({ step, token }: Leased): { text: string; values: unknown[] } => ({
  text: 'SELECT * FROM platform.scope_begin_step($1, $2)',
  values: [step, token],
});
/** What the opener says, or the code of its refusal, in a transaction of its own. */
const answered = (client: Client, of: Leased): Promise<string> =>
  inTransaction(client, async () => {
    try {
      const { rows } = await client.query<Record<string, unknown>>(opening(of));
      const { answer, ...beside } = rows[0] ?? {};
      assert.equal(rows.length, 1);
      if (answer !== 'opened') {
        assert.deepEqual(new Set(Object.values(beside)), new Set([null]), 'told beyond the answer');
        const { rows: after } = await client.query<{ was: string | null }>(
          'SELECT pg_current_xact_id_if_assigned()::text AS was',
        );
        assert.equal(after[0]?.was, null, 'it wrote or held something');
      }
      return String(answer);
    } catch (error) {
      const { code } = error as DatabaseError;
      if (code === undefined) throw error;
      return code;
    }
  });
const answerTo = (login: string, on: string, of: Leased): Promise<string> =>
  as(login, on, (client) => answered(client, of));

/** The message with which a statement is refused for a missing right, else null. */
async function denied(
  client: Client,
  statement: string | { text: string; values: unknown[] },
): Promise<string | null> {
  try {
    await inTransaction(client, () => client.query(statement));
    return null;
  } catch (error) {
    const { code, message } = error as DatabaseError;
    return code === '42501' && message.startsWith('permission denied for ') ? message : null;
  }
}

test('job logins: every login may execute what is on its list, and no other function of the product [ADR-003, ADR-014, LD-203]', async () => {
  await connected(server.url(database), async (client) => {
    const { rows } = await client.query<{ login: string; functions: string[] }>(
      `SELECT r.rolname AS login,
              ARRAY(SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                       AND has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS functions
         FROM pg_roles r WHERE r.rolcanlogin AND r.rolname LIKE 'rcm%'`,
    );
    assert.deepEqual(
      Object.fromEntries(rows.map(({ login, functions }) => [login, functions.sort()])),
      Object.fromEntries(
        Object.entries(mayExecute).map(([login, functions]) => [login, [...functions].sort()]),
      ),
    );
  });
  assert.deepEqual(
    logins.map(({ name }) => name),
    Object.keys(mayExecute),
  );
});

test('job logins: the taker and the jobs hold the use of their schemas and their functions, and no right on anything else [ADR-003, LD-202]', () => {
  // Everything that names the role in this database: a table, a column, a sequence, a type,
  // a policy and what is made later among it. Rights of the server itself have no database.
  const holds = (login: string): string[] =>
    server
      .sql(
        database,
        `SELECT pg_describe_object(d.classid, d.objid, d.objsubid) FROM pg_shdepend d
          WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = '${login}'::regrole
            AND d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND d.classid <> 'pg_proc'::regclass`,
      )
      .split('\n')
      .sort();
  assert.deepEqual(holds('rcm_queue'), ['schema queue']);
  for (const login of jobLogins) {
    // The one that checks received files calls functions of a third schema.
    const files = login === 'rcm_job_normal' ? ['schema files'] : [];
    assert.deepEqual(holds(login), [...files, 'schema platform', 'schema queue'], login);
  }
  for (const login of newLogins) {
    const { stated } = JSON.parse(
      server.sql(
        database,
        `SELECT json_build_object('stated', json_build_array(
           (SELECT count(*) FROM pg_auth_members WHERE member = '${login}'::regrole OR roleid = '${login}'::regrole),
           (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
               AND (has_table_privilege('${login}', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                    OR has_any_column_privilege('${login}', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))),
           (SELECT count(*) FROM pg_namespace WHERE has_schema_privilege('${login}', oid, 'CREATE'))))`,
      ),
    ) as { stated: number[] };
    assert.deepEqual(stated, [0, 0, 0], login);
  }
});

test('job logins: the check of the catalogue names a wrong limit, an attribute, a membership, a right on a table and a function too many or too few [ADR-003, LD-203]', async () => {
  const url = server.url(database);
  const take = 'queue.take(text,text,text[],integer,integer)';
  const extend = 'queue.extend(uuid[],bytea[])';
  const ofRoles = (): Promise<string[]> => connected(url, (client) => roleDifferences(client));
  const ofCatalogue = (): Promise<string[]> => catalogueDifferences(url);
  assert.deepEqual([await ofRoles(), await ofCatalogue()], [[], []]);
  for (const [check, done, undone, finding] of [
    [
      ofRoles,
      'ALTER ROLE rcm_queue SET lock_timeout = 5000',
      'ALTER ROLE rcm_queue SET lock_timeout = 2000',
      'rcm_queue: lock_timeout is 5000, declared 2000',
    ],
    [
      ofRoles,
      'ALTER ROLE rcm_job_bulk SET transaction_timeout = 0',
      'ALTER ROLE rcm_job_bulk SET transaction_timeout = 60000',
      'rcm_job_bulk: transaction_timeout is 0, declared 60000',
    ],
    [
      ofRoles,
      'ALTER ROLE rcm_job_interactive CONNECTION LIMIT 7',
      'ALTER ROLE rcm_job_interactive CONNECTION LIMIT 6',
      'rcm_job_interactive: connection limit is 7, declared 6',
    ],
    [
      ofRoles,
      'ALTER ROLE rcm_job_bulk BYPASSRLS',
      'ALTER ROLE rcm_job_bulk NOBYPASSRLS',
      'rcm_job_bulk: BYPASSRLS is set',
    ],
    [
      ofRoles,
      'GRANT rcm_owner_queue TO rcm_job_normal',
      'REVOKE rcm_owner_queue FROM rcm_job_normal',
      'rcm_job_normal: is a member of rcm_owner_queue',
    ],
    [
      ofCatalogue,
      'GRANT SELECT ON identity.firm TO rcm_job_normal',
      'REVOKE SELECT ON identity.firm FROM rcm_job_normal',
      'identity.firm: rcm_job_normal SELECT is held and not declared',
    ],
    [
      ofCatalogue,
      `GRANT EXECUTE ON FUNCTION ${take} TO rcm_job_normal`,
      `REVOKE EXECUTE ON FUNCTION ${take} FROM rcm_job_normal`,
      `${take}: rcm_job_normal may execute it, and functions.ts does not say so`,
    ],
    [
      ofCatalogue,
      `GRANT EXECUTE ON FUNCTION ${extend} TO rcm_queue`,
      `REVOKE EXECUTE ON FUNCTION ${extend} FROM rcm_queue`,
      `${extend}: rcm_queue may execute it, and functions.ts does not say so`,
    ],
    [
      ofCatalogue,
      `REVOKE EXECUTE ON FUNCTION ${extend} FROM rcm_job_bulk`,
      `GRANT EXECUTE ON FUNCTION ${extend} TO rcm_job_bulk`,
      `${extend}: rcm_job_bulk may not execute it, and functions.ts says so`,
    ],
  ] as const) {
    server.sql(database, done);
    try {
      assert.deepEqual(await check(), [finding]);
    } finally {
      server.sql(database, undone);
    }
  }
  assert.deepEqual([await ofRoles(), await ofCatalogue()], [[], []]);
});

/**
 * Every function and table of the product, from the catalogue and from no list. A null that is
 * written as it is would do away with the call of a strict function, and with its refusal.
 */
const everyFunction = (): { name: string; call: string }[] =>
  JSON.parse(
    server.sql(
      database,
      `SELECT json_agg(json_build_object('name', p.oid::regprocedure::text, 'call',
                'SELECT ' || p.oid::regproc || '(' || coalesce((
                   SELECT string_agg('(SELECT NULL::' || format_type(a.type, NULL) || ')', ', ' ORDER BY a.place)
                     FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a (type, place)), '') || ')'))
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`,
    ),
  ) as { name: string; call: string }[];
const everyTable = (): { name: string; column: string }[] =>
  JSON.parse(
    server.sql(
      database,
      `SELECT json_agg(json_build_object('name', c.oid::regclass::text, 'column', a.attname))
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = 1
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p')`,
    ),
  ) as { name: string; column: string }[];

test('job logins: the taker calls its four functions, and every other function and every table is refused to it [ADR-014, LD-203]', async () => {
  const functions = everyFunction();
  assert.ok(functions.length > 40, 'the walk found the functions');
  await as('rcm_queue', database, async (client) => {
    for (const { name, call } of functions) {
      const wasDenied = (await denied(client, call)) !== null;
      assert.equal(wasDenied, !ofTheTaker.includes(name), name);
    }
    for (const { name } of everyTable()) {
      assert.match(
        (await denied(client, `SELECT FROM ${name} LIMIT 1`)) ?? '',
        /^permission/,
        name,
      );
    }
    // With something to say, too: each runs, in a transaction of its own.
    for (const call of [
      `SELECT * FROM queue.take('bulk', 'none', '{sample.job_bulk}', 1, 1)`,
      'SELECT queue.sweep(1)',
      'SELECT queue.job_settle(1)',
      'SELECT queue.platform_job_settle(1)',
    ]) {
      await inTransaction(client, () => client.query(call));
    }
  });
});

test('job logins: a job calls what is on its list, and every other function is refused to it [ADR-014, LD-203]', async () => {
  const functions = everyFunction();
  for (const login of jobLogins) {
    await as(login, database, async (client) => {
      for (const { name, call } of functions) {
        const wasDenied = (await denied(client, call)) !== null;
        assert.equal(wasDenied, mayExecute[login]?.includes(name) !== true, `${login}: ${name}`);
      }
    });
  }
});

test('job logins: take, sweep, both settlings, the opener of the staff and the opening of a job are refused to a job by name [ADR-014, LD-202, LD-203]', async () => {
  for (const login of jobLogins) {
    await as(login, database, async (client) => {
      for (const [name, call] of [
        ['take', `SELECT * FROM queue.take('normal', 'none', '{sample.job_normal}', 1, 1)`],
        ['sweep', 'SELECT queue.sweep(1)'],
        ['job_settle', 'SELECT queue.job_settle(1)'],
        ['platform_job_settle', 'SELECT queue.platform_job_settle(1)'],
        ['scope_begin', `SELECT * FROM platform.scope_begin('an invented session')`],
        [
          'job_open',
          `SELECT * FROM queue.job_open('sample.run_notes', true, '{}', 'sample.job_normal',
                                        'sample', '${subject}', now(), 5::smallint)`,
        ],
        ['scope_begin_platform_step', opening({ step: subject, job: '', token: Buffer.alloc(32) })],
      ] as const) {
        const statement =
          typeof call === 'string'
            ? call
            : { ...call, text: call.text.replace('scope_begin_step', name) };
        assert.equal(
          await denied(client, statement),
          `permission denied for function ${name}`,
          `${login}: ${name}`,
        );
      }
    });
  }
});

test('job logins: a step opens for the login that its kind is registered to, and for no other [ADR-014, LD-203]', async () => {
  const everyone = ['rcm_application', ...newLogins];
  const own: Record<string, string> = {
    job_interactive: 'rcm_job_interactive',
    job_normal: 'rcm_job_normal',
    job_bulk: 'rcm_job_bulk',
  };
  for (const word of words) {
    const of = leased(granted, word);
    const stood = standing(granted, of);
    const given: Record<string, string> = {};
    // The one that may comes last, so that the answer of the others is of a step that waits.
    for (const login of everyone.toSorted((one) => (one === own[word] ? 1 : -1))) {
      given[login] = await answerTo(login, granted, of);
    }
    assert.deepEqual(
      given,
      Object.fromEntries(everyone.map((login) => [login, own[word] === login ? 'opened' : 'gone'])),
      word,
    );
    assert.deepEqual(standing(granted, of), stood, `${word}: the step and its job are untouched`);
  }
});

test('job logins: a login that may not open a step is told gone whatever its job has come to [ADR-014, LD-203]', async () => {
  const of = leased(granted, 'job_normal');
  server.sql(
    granted,
    `UPDATE identity.job SET state = 'stopped', end_cause = 'user_gone', finished_at = now() WHERE id = '${of.job}'`,
  );
  assert.equal(await answerTo('rcm_job_normal', granted, of), 'ended');
  assert.equal(await answerTo('rcm_job_bulk', granted, of), 'gone');
  assert.equal(await answerTo('rcm_application', granted, of), 'gone');
  // And without the token nobody is told more.
  const other = { ...of, token: Buffer.alloc(32, 7) };
  assert.equal(await answerTo('rcm_job_normal', granted, other), 'gone');
});

test('job logins: while one job login holds a step, another with the same token is refused at once [ADR-014, LD-203]', async () => {
  const of = leased(database, 'job_normal');
  await as('rcm_job_normal', database, async (holder) => {
    await inTransaction(holder, async () => {
      const { rows } = await holder.query<{ answer: string }>(opening(of));
      assert.equal(rows[0]?.answer, 'opened');
      await as('rcm_job_bulk', database, async (client) => {
        await client.query("SET lock_timeout = '50ms'");
        assert.equal(await answered(client, of), 'gone', 'and not 55P03: it waits for nobody');
      });
      const { rows: scope } = await holder.query<Record<string, unknown>>(
        `SELECT platform.scope_kind() AS kind, platform.scope_firm() AS firm, platform.scope_account() AS account,
                platform.scope_is_of_staff() AS of_staff`,
      );
      assert.deepEqual(scope, [{ kind: 'job', firm, account: person, of_staff: false }]);
    });
  });
});

test('job logins: a job login becomes no other role, and a role that is only taken on opens nothing [ADR-003, LD-203]', async () => {
  const of = leased(database, 'job_normal');
  await as('rcm_job_bulk', database, async (client) => {
    for (const change of [
      'SET ROLE rcm_job_normal',
      'SET ROLE rcm_owner_scope',
      'SET SESSION AUTHORIZATION rcm_job_normal',
    ]) {
      await assert.rejects(client.query(change), { code: '42501' }, change);
    }
    // Its own name it may state, which changes nothing.
    await client.query('SET SESSION AUTHORIZATION rcm_job_bulk');
    assert.equal(await answered(client, of), 'gone');
  });
  // Who takes the name of the right login without being it is refused by the check itself.
  await connected(server.url(database), async (client) => {
    await client.query('SET ROLE rcm_job_normal');
    assert.equal(await answered(client, of), 'gone');
    await client.query('RESET ROLE');
    await client.query('SET ROLE rcm_owner_scope');
    assert.equal(await answered(client, of), 'gone', 'the owner of the opener itself');
  });
  assert.equal(await answerTo('rcm_job_normal', database, of), 'opened');
});

test('job logins: the word that counts is the one the registry holds when the step is opened [ADR-014, LD-203]', async () => {
  const kind = kindOf('job_interactive');
  const word = (role: string): string =>
    `UPDATE queue.step_kind SET role = '${role}' WHERE code = '${kind}'`;
  const of = leased(granted, 'job_interactive');
  const stood = standing(granted, of);
  try {
    server.sql(granted, word('job_bulk'));
    assert.equal(await answerTo('rcm_job_interactive', granted, of), 'gone');
    assert.equal(await answerTo('rcm_job_bulk', granted, of), 'opened');
    server.sql(granted, word('job_interactive'));
    // Changed while the opener waits for the step: what it wrote is not used.
    await connected(server.url(granted), async (holder) => {
      await holder.query('BEGIN');
      await holder.query(`SELECT FROM queue.step WHERE id = '${of.step}' FOR NO KEY UPDATE`);
      const opened = answerTo('rcm_job_interactive', granted, of);
      await waitingFor(server, granted);
      server.sql(granted, word('job_bulk'));
      await holder.query('COMMIT');
      assert.equal(await opened, '40001');
    });
  } finally {
    server.sql(granted, word('job_interactive'));
  }
  // The registry keeps a kind while a step of it waits. Were it gone all the same, the step
  // would be nobody's.
  const removed = `DELETE FROM queue.step_kind WHERE code = '${kind}'`;
  assert.throws(() => server.sql(granted, removed), /step_waits_for_kind/);
  server.sql(granted, `ALTER TABLE queue.step DROP CONSTRAINT step_waits_for_kind; ${removed}`);
  for (const login of ['rcm_application', ...newLogins]) {
    assert.equal(await answerTo(login, granted, of), 'gone', login);
  }
  assert.deepEqual(standing(granted, of), stood);
});

test('job logins: under the scope of its job and under none, every table is closed to a job login [ADR-002, LD-202]', async () => {
  const all = everyTable();
  assert.ok(all.length > 30, 'the walk found the tables');
  const triedAll = async (client: Client, login: string): Promise<void> => {
    for (const { name, column } of all) {
      for (const statement of [
        `SELECT FROM ${name} LIMIT 1`,
        `INSERT INTO ${name} DEFAULT VALUES`,
        `UPDATE ${name} SET ${column} = DEFAULT`,
        `DELETE FROM ${name}`,
      ]) {
        assert.equal(await attempt(client, statement), '42501', `${login}: ${statement}`);
      }
    }
  };
  for (const [login, word] of [
    ['rcm_job_interactive', 'job_interactive'],
    ['rcm_job_normal', 'job_normal'],
    ['rcm_job_bulk', 'job_bulk'],
  ] as const) {
    const of = leased(database, word);
    await as(login, database, async (client) => {
      await inTransaction(client, () => triedAll(client, login));
      await inTransaction(client, async () => {
        const { rows } = await client.query<{ answer: string }>(opening(of));
        assert.equal(rows[0]?.answer, 'opened');
        await triedAll(client, login);
        // The control: the scope was open all the time.
        const { rows: scope } = await client.query('SELECT platform.scope_firm() AS firm');
        assert.deepEqual(scope, [{ firm }]);
      });
    });
  }
});

test('job logins: each session has the limits of table 6.4, and is ended by them [NFR-RES-19, ADR-055, LD-203]', async () => {
  const named = [
    'statement_timeout',
    'idle_in_transaction_session_timeout',
    'transaction_timeout',
    'lock_timeout',
    'deadlock_timeout',
  ];
  const ofTheJobs = ['30s', '5s', '1min', '10s', '1s'];
  for (const [login, wanted] of [
    ['rcm_queue', ['30s', '5s', '1min', '2s', '1s']],
    ...jobLogins.map((job) => [job, ofTheJobs] as const),
  ] as const) {
    await as(login, database, async (client) => {
      const { rows } = await client.query<{ setting: string }>(
        'SELECT current_setting(name) AS setting FROM unnest($1::text[]) WITH ORDINALITY AS n (name, place) ORDER BY place',
        [named],
      );
      assert.deepEqual(
        rows.map(({ setting }) => setting),
        wanted,
        login,
      );
    });
  }
  // That a limit ends what runs past it, shown with short ones: the settings are the same.
  const of = leased(database, 'job_normal');
  await connected(server.url(database), async (holder) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT FROM queue.step WHERE id = '${of.step}' FOR NO KEY UPDATE`);
    await as('rcm_job_normal', database, async (client) => {
      await client.query("SET lock_timeout = '50ms'");
      assert.equal(await answered(client, of), '55P03');
      await client.query("SET lock_timeout = 0; SET statement_timeout = '50ms'");
      assert.equal(await answered(client, of), '57014');
    });
    await holder.query('ROLLBACK');
  });
});

test('job logins: the bootstrap brings them to a server of the release before, and changes nothing when it runs again [ADR-003, LD-203]', async () => {
  // Roles are of the whole server, so this one is a server of its own.
  const older = startServer();
  try {
    const name = older.createDatabase();
    const later = [...newLogins, 'rcm_resolve', 'rcm_sign_in'];
    const before = logins.filter((login) => !later.includes(login.name));
    older.sql(name, renderBootstrap(owners, before));
    assert.equal(before.length, 3);
    const roles = (): string =>
      older.sql(
        name,
        `SELECT string_agg(rolname, ' ' ORDER BY rolname) FROM pg_roles WHERE rolname LIKE 'rcm%' AND rolcanlogin`,
      );
    assert.equal(roles(), 'rcm_application rcm_emergency rcm_migration');
    const differences = (): Promise<string[]> =>
      connected(older.url(name), (client) => roleDifferences(client));
    for (const time of ['first', 'second']) {
      older.sql(name, renderBootstrap(owners, logins));
      assert.deepEqual(await differences(), [], time);
    }
    assert.equal(
      roles(),
      'rcm_application rcm_emergency rcm_job_bulk rcm_job_interactive rcm_job_normal rcm_migration rcm_queue rcm_resolve rcm_sign_in',
    );
    await migrate({ url: older.url(name, 'rcm_migration'), folder: migrationsFolder });
    older.sql(name, renderBootstrap(owners, logins));
    assert.deepEqual(await catalogueDifferences(older.url(name)), []);
  } finally {
    older.stop();
  }
});

test('job logins: outside this package no test gives a function of a step or of the queue to a login [LD-199, LD-203]', () => {
  // In here some do, to show that the check of the catalogue names it.
  const root = resolve(import.meta.dirname, '../../..');
  const gives = new RegExp(
    [
      String.raw`(?:EXECUTE|ALL)\b[^;]*?\b(?:queue\.|scope_begin_|audit_append)[^;]*?`,
      // Every function of a schema at once.
      String.raw`(?:EXECUTE|ALL)\b[^;]*?\bIN\s+SCHEMA\b[^;]*?\b(?:queue|platform)\b[^;]*?`,
      // One of the logins itself, whose rights the member then has.
      String.raw`(?:"?\w+"?\s*,\s*)*"?rcm_(?:queue|job_\w+)\b[^;]*?`,
    ]
      .map((what) => String.raw`GRANT\s+${what}\bTO\b`)
      .join('|'),
    'i',
  );
  const files = globSync(['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts', 'tools/**/*.ts'], {
    cwd: root,
  });
  for (const line of [
    'GRANT EXECUTE ON FUNCTION queue.take(text) TO rcm_application',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA queue TO rcm_application',
    'GRANT ALL ON ALL ROUTINES IN SCHEMA sample, platform TO rcm_application',
    'GRANT rcm_queue TO rcm_application',
    'GRANT rcm_application, rcm_job_bulk TO CURRENT_USER',
  ]) {
    assert.match(line, gives);
  }
  for (const line of [
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA sample TO rcm_job_normal',
    'GRANT SELECT ON sample.note TO rcm_job_normal',
  ]) {
    assert.doesNotMatch(line, gives);
  }
  const found = files.filter((file) => gives.test(readFileSync(resolve(root, file), 'utf8')));
  const here = found.filter((file) => file.startsWith('packages/schema/'));
  assert.ok(here.includes('packages/schema/src/job-logins.test.ts'), 'the control');
  assert.deepEqual(
    found.filter((file) => !here.includes(file)),
    [],
  );
});
