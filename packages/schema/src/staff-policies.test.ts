import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { logins } from './roles.ts';
import { tables, type Right } from './tables.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { firm, madeQueue, uuid } from './test-support/queue.ts';
import { samples, sampleSql } from './test-support/samples.ts';
import { kinds, openerSql, opens, type Stated } from './test-support/scope.ts';

// The roles that log in for people serve a scope that a member of the staff opened, and no
// other: every policy of theirs asks for it, whatever it asks beside (record 002 point 6).

const server = startServer();
after(() => {
  server.stop();
});
const notPermitted = '42501';
const others = kinds.filter((kind) => kind !== 'staff');
const all = [...tables, ...samples];

/** The staff with every right there is. A scope of another kind says the same but its kind. */
const staff: Stated = {
  firm: firm(1),
  account: firm(1),
  all: true,
  practices: [uuid(501)],
  permissions: all.flatMap(({ shape }) => (shape.by === 'firm' ? [shape.permission] : [])),
  purpose: 'sample.run',
};

/** Rows of two firms in every table that has a policy for a login. */
const rows = [1, 2]
  .map((of) => {
    const [id, practice] = [firm(of), uuid(500 + of)];
    const key = (tail: number): string => `sha256('${String(of)} ${String(tail)}')`;
    return `
INSERT INTO identity.practice (id, firm_id, state) VALUES ('${practice}', '${id}', 'active');
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${id}', '${id}', 'firm_user', 'sample_role', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${id}', '${id}', true, NULL, 'in_force');
INSERT INTO identity.location_setting (firm_id, level, practice_id, matter, allowed, state, version)
VALUES ('${id}', 'firm', NULL, 'viewing', true, 'in_force', 1);
INSERT INTO identity.invitation (firm_id, email_address, account_kind, invited_by, state, expires_at)
VALUES ('${id}', 'a@sample.example', 'firm_user', '${id}', 'pending', now());
INSERT INTO platform.request_key (firm_id, account_id, key_hash, operation, input_hash)
VALUES ('${id}', '${id}', ${key(1)}, 'sample.run', ${key(0)}), ('${id}', '${id}', ${key(2)}, 'sample.run', ${key(0)});
INSERT INTO platform.request_key_outcome (firm_id, account_id, key_hash, outcome, made)
VALUES ('${id}', '${id}', ${key(1)}, 'done', '{}');
INSERT INTO settings.setting (firm_id, practice_id, key, value, version, replaced_version, weakens, reason, set_by)
VALUES ('${id}', NULL, 'sample.key', 'one', 1, 0, false, 'invented', '${id}'),
       ('${id}', '${practice}', 'sample.key', 'one', 1, 0, false, 'invented', '${id}');
INSERT INTO files.stored_object (firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
VALUES ('${id}', '${practice}', 'sample', '${uuid(1)}', '${uuid(10 + of)}', 1, ${key(0)}, '${uuid(20 + of)}');
INSERT INTO files.upload (firm_id, account_id, practice_id, declared_size)
VALUES ('${id}', '${id}', '${practice}', 1);
INSERT INTO files.received_file_live_key (id, firm_id, content_hash)
VALUES ('${uuid(40 + of)}', '${id}', '\\x01'::bytea || ${key(0)});
INSERT INTO files.part (firm_id, practice_id, receipt_id, number, origin, received_at, received_file_hash, content_hash, page_range, state)
VALUES ('${id}', '${practice}', '${uuid(40 + of)}', 1, 'platform', '2027-01-15T12:00:00Z', '\\x01'::bytea || ${key(0)}, ${key(0)}, '[1]', 'ready');
${samples
  .map(
    ({ name }) => `INSERT INTO ${name} (firm_id, practice_id, account_id, note)
VALUES ('${id}', '${practice}', '${id}', 'invented');`,
  )
  .join('\n')}`;
  })
  .join('\n');

/** One new row of the first firm for each table that a login adds rows to. */
const adds: Record<string, string> = {
  'platform.request_key': `(firm_id, account_id, key_hash, operation, input_hash)
     VALUES ('${firm(1)}', '${firm(1)}', sha256('new'), 'sample.run', sha256('new'))`,
  'platform.request_key_outcome': `(firm_id, account_id, key_hash, outcome, made)
     VALUES ('${firm(1)}', '${firm(1)}', sha256('1 2'), 'done', '{}')`,
  'settings.setting': `(firm_id, key, value, version, replaced_version, weakens, reason)
     VALUES ('${firm(1)}', 'sample.other', 'one', 1, 0, false, 'invented')`,
  'files.stored_object': `(firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
     VALUES ('${firm(1)}', '${uuid(501)}', 'sample', '${uuid(1)}', '${uuid(31)}', 1, sha256('new'), '${uuid(32)}')`,
  'files.upload': `(firm_id, account_id, practice_id, declared_size)
     VALUES ('${firm(1)}', '${firm(1)}', '${uuid(501)}', 1)`,
  'sample.claim_event': `(firm_id, practice_id, account_id, note)
     VALUES ('${firm(1)}', '${uuid(501)}', '${firm(1)}', 'new')`,
  'sample.work_item': `(firm_id, practice_id, note) VALUES ('${firm(1)}', '${uuid(501)}', 'new')`,
  'sample.firm_setting': `(firm_id, practice_id, account_id, note)
     VALUES ('${firm(1)}', '${uuid(501)}', '${firm(1)}', 'new')`,
};
/** A change of each table that a login changes. It reads no column: its own policy alone decides. */
const changes: Record<string, string> = {
  'files.stored_object': `state = 'withheld'`,
  'files.upload': 'bytes_stored = 1',
  'sample.work_item': `note = 'new'`,
  'sample.firm_setting': `note = 'new'`,
  'sample.preference': `note = 'new'`,
};

/** For the tests that leave the database as it was. */
let shared: string;
before(async () => {
  shared = await made();
});
async function made(firms?: number): Promise<string> {
  const database = await madeQueue(server, firms);
  server.sql(
    database,
    `${openerSql} GRANT EXECUTE ON FUNCTION platform.scope_open_for_test TO ${logins.map(({ name }) => name).join(', ')};
     -- The taker has nothing to call in this schema, and is asked under a scope here as the others.
     GRANT USAGE ON SCHEMA platform TO rcm_queue;
     -- A copy has not the rights on the database itself, and the samples have a schema of their own.
     GRANT CREATE ON DATABASE ${database} TO rcm_owner_tables;
     ${sampleSql}
     INSERT INTO identity.role_key (code, side) VALUES ('sample_role', 'firm') ON CONFLICT DO NOTHING;
     ${rows}`,
  );
  return database;
}

/** Each half of each policy that holds for a login: of its own, of its roles, of everybody. */
const halvesOf = (login: string): string => `
  SELECT p.polrelid::regclass::text AS table, p.polname::text AS name, half.of,
         pg_get_expr(half.tree, p.polrelid) AS asks
    FROM pg_policy p CROSS JOIN LATERAL (VALUES ('using', p.polqual), ('check', p.polwithcheck)) AS half (of, tree)
   WHERE half.tree IS NOT NULL
     AND EXISTS (SELECT FROM unnest(p.polroles) AS of (role)
                  WHERE CASE of.role WHEN 0 THEN true ELSE pg_has_role('${login}', of.role, 'USAGE') END)
   ORDER BY 1, 2, 3`;
interface Half {
  table: string;
  name: string;
  of: string;
  asks: string;
}
const named = ({ table, name, of }: Half): string => `${table} ${name} ${of}`;

/** The halves that let a row through that is in every way of the scope. */
async function passing(on: Client, login: string, scope: Stated | null): Promise<string[]> {
  const { rows: halves } = await on.query<Half>(halvesOf(login));
  return await inTransaction(on, async () => {
    if (scope !== null) await on.query(opens(scope));
    const through: string[] = [];
    for (const half of halves) {
      const { rows: told } = await on.query<{ passes: boolean | null }>(
        `SELECT (${half.asks}) AS passes
           FROM (SELECT (jsonb_populate_record(NULL::${half.table}, $1)).*) AS one`,
        [
          {
            // The firm, its row and its own account have one identifier.
            id: half.table === 'identity.practice' ? uuid(501) : firm(1),
            firm_id: firm(1),
            account_id: firm(1),
            practice_id: uuid(501),
          },
        ],
      );
      if (told[0]?.passes === true) through.push(named(half));
    }
    return through;
  });
}

test('staff policies: each half of each policy of a login lets a scope of the staff through and no other [ADR-002, LD-197, LD-202, SR-P2-014]', async () => {
  for (const { name: login } of logins) {
    await connected(server.url(shared, login), async (on) => {
      const { rows: halves } = await on.query<Half>(halvesOf(login));
      const every = halves.map(named);
      // The walk is of the catalogue, and it is as long as the declarations say.
      const declared = all.flatMap(({ name: table, shape, rights }) =>
        shape.by === 'platform' || shape.by === 'none'
          ? []
          : (rights[login] ?? []).flatMap((right) =>
              (right === 'UPDATE'
                ? ['check', 'using']
                : [right === 'INSERT' ? 'check' : 'using']
              ).map((half) => `${table} ${login}_${right.toLowerCase()} ${half}`),
            ),
      );
      assert.deepEqual([...every].sort(), declared.sort());
      assert.deepEqual(await passing(on, login, staff), every, `${login}: the control`);
      for (const kind of others) {
        assert.deepEqual(await passing(on, login, { ...staff, kind }), [], `${login}: ${kind}`);
      }
      assert.deepEqual(await passing(on, login, null), [], `${login}: without a scope`);
    });
  }
});

test('staff policies: a policy that lacks the condition, in one half too, is found [ADR-002, LD-202]', async () => {
  const database = await made();
  const ofFirm = 'firm_id = (SELECT platform.scope_firm())';
  server.sql(
    database,
    `ALTER POLICY rcm_application_insert ON platform.request_key WITH CHECK (${ofFirm});
     ALTER POLICY rcm_application_update ON sample.work_item WITH CHECK (${ofFirm});
     CREATE POLICY invented ON sample.claim_state FOR SELECT TO PUBLIC USING (${ofFirm});
     GRANT SELECT ON sample.claim_state TO rcm_emergency;`,
  );
  for (const [login, found] of [
    [
      'rcm_application',
      [
        'platform.request_key rcm_application_insert check',
        'sample.claim_state invented using',
        'sample.work_item rcm_application_update check',
      ],
    ],
    ['rcm_emergency', ['sample.claim_state invented using']],
  ] as const) {
    await connected(server.url(database, login), async (on) => {
      for (const kind of others) {
        assert.deepEqual((await passing(on, login, { ...staff, kind })).sort(), found, kind);
      }
    });
  }
});

test('staff policies: under a scope of another kind every read is empty and every write is refused [ADR-002, LD-202, SR-P2-014, FR-P2-001]', async () => {
  const withRight = (login: string, right: Right): string[] =>
    all
      .filter(({ shape }) => shape.by !== 'platform' && shape.by !== 'none')
      .filter(({ rights }) => rights[login]?.includes(right))
      .map(({ name }) => name);
  // A table that comes with a right to write has its write here.
  assert.deepEqual(withRight('rcm_application', 'INSERT').sort(), Object.keys(adds).sort());
  assert.deepEqual(withRight('rcm_application', 'UPDATE').sort(), Object.keys(changes).sort());
  const ownRows = (table: string): number =>
    Number(
      server.sql(
        shared,
        `SELECT count(*) FROM ${table} WHERE ${table === 'identity.firm' ? 'id' : 'firm_id'} = '${firm(1)}'`,
      ),
    );
  for (const login of ['rcm_application', 'rcm_emergency']) {
    await connected(server.url(shared, login), async (on) => {
      for (const kind of kinds) {
        await inTransaction(on, async () => {
          await on.query(opens({ ...staff, kind }));
          const isStaff = kind === 'staff';
          for (const table of withRight(login, 'SELECT')) {
            const own = ownRows(table);
            assert.ok(own > 0, `${table} has no row to see`);
            const seen = await attempt(on, `SELECT FROM ${table}`);
            assert.equal(seen, isStaff ? own : 0, `${login}: ${kind}: ${table}`);
          }
          for (const table of withRight(login, 'INSERT')) {
            const added = await attempt(on, `INSERT INTO ${table} ${adds[table] ?? ''}`);
            assert.equal(added, isStaff ? 1 : notPermitted, `${kind}: adds to ${table}`);
          }
          for (const table of withRight(login, 'UPDATE')) {
            const changed = await attempt(on, `UPDATE ${table} SET ${changes[table] ?? ''}`);
            assert.equal(Number(changed) > 0, isStaff, `${kind}: changes ${table}`);
          }
          for (const table of withRight(login, 'DELETE')) {
            const removed = await attempt(on, `DELETE FROM ${table}`);
            assert.equal(Number(removed) > 0, isStaff, `${kind}: removes from ${table}`);
          }
        });
      }
      // Before any scope there is nothing either.
      for (const table of withRight(login, 'SELECT')) {
        assert.equal((await on.query(`SELECT FROM ${table}`)).rowCount, 0, `${login}: ${table}`);
      }
    });
  }
});

test('scope of the staff: yes for the staff, no for every other kind, and nothing where no scope holds [ADR-002, LD-202]', async () => {
  const asks = async (on: Client): Promise<unknown> =>
    (await on.query<{ is: boolean | null }>('SELECT platform.scope_is_of_staff() AS is')).rows[0]
      ?.is;
  for (const login of ['rcm_application', 'rcm_emergency']) {
    await connected(server.url(shared, login), async (on) => {
      assert.equal(await asks(on), null);
      for (const kind of kinds) {
        await inTransaction(on, async () => {
          await on.query(opens({ ...staff, kind }));
          assert.equal(await asks(on), kind === 'staff', kind);
          // What was signed for the staff is nothing once it is changed.
          await on.query(
            `SELECT set_config('rcm.scope_head', overlay(current_setting('rcm.scope_head') PLACING 'ff' FROM 77), true)`,
          );
          assert.equal(await asks(on), null, `${kind}, changed`);
        });
      }
    });
  }
});

test('catalogue: a policy without the condition, and its reader changed or given away, are each reported [ADR-002, ADR-041, LD-202]', async () => {
  const database = await madeQueue(server);
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `ALTER POLICY rcm_application_select ON identity.firm USING (id = (SELECT platform.scope_firm()));
     ALTER POLICY rcm_emergency_select ON settings.setting
       USING (firm_id = (SELECT platform.scope_firm())
              AND (practice_id IS NULL OR (SELECT platform.scope_all())
                   OR practice_id = ANY ((SELECT platform.scope_practices())::uuid[])));
     CREATE OR REPLACE FUNCTION platform.scope_is_of_staff() RETURNS boolean
       LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
       RETURN platform.scope_kind() IN ('staff', 'job');
     GRANT EXECUTE ON FUNCTION platform.scope_is_of_staff() TO rcm_owner_queue, PUBLIC;`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'identity.firm: the policy rcm_application_select differs from the generated one',
    'platform.scope_is_of_staff(): every role may run this function',
    'platform.scope_is_of_staff(): its definition is not the one in function-bodies.json',
    'platform.scope_is_of_staff(): rcm_owner_queue may execute it, and functions.ts does not say so',
    'settings.setting: the policy rcm_emergency_select differs from the generated one',
  ]);
});

interface Plan {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Index Cond'?: string;
  Output?: string[];
  Plans?: Plan[];
}
const nodesOf = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];

test('staff policies: over many rows the condition is asked once a statement, and the firm is still sought by its index [ADR-002, NF-P2-06]', async () => {
  const database = await made(100);
  server.sql(
    database,
    `INSERT INTO settings.setting (firm_id, key, value, version, replaced_version, weakens, reason, set_by)
     SELECT ('0193a000-0000-7000-8000-' || lpad(f::text, 12, '0'))::uuid, 'sample.key_' || n, 'one', 1, 0, false, 'invented',
            ('0193a000-0000-7000-8000-' || lpad(f::text, 12, '0'))::uuid
       FROM generate_series(1, 100) f, generate_series(1, 200) n;
     ANALYZE settings.setting`,
  );
  await connected(server.url(database, 'rcm_application'), async (on) => {
    const planOf = async (kind: string): Promise<Plan[]> =>
      await inTransaction(on, async () => {
        await on.query(opens({ ...staff, kind }));
        const { rows: told } = await on.query<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
          'EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) SELECT value FROM settings.setting ORDER BY firm_id, key',
        );
        const plan = told[0]?.['QUERY PLAN'][0].Plan;
        assert.ok(plan);
        return nodesOf(plan);
      });
    const asked = (nodes: Plan[]): number[] =>
      nodes
        .filter((node) => node['Parent Relationship'] === 'InitPlan')
        .filter(({ Output }) => Output?.some((text) => text.includes('scope_is_of_staff')))
        .map((node) => node['Actual Loops']);
    const nodes = await planOf('staff');
    assert.equal(nodes[0]?.['Actual Rows'], 202);
    assert.deepEqual(asked(nodes), [1]);
    assert.ok(nodes.some((node) => node['Index Cond']?.includes('firm_id = ')));
    const ofJob = await planOf('job');
    assert.equal(ofJob[0]?.['Actual Rows'], 0);
    assert.deepEqual(asked(ofJob), [1]);
  });
});
