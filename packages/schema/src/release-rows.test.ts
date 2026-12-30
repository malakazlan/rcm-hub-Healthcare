import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import { migrationsFolder } from './files.ts';
import { AnotherRunIsActive, migrate, NotTheMigrationLogin, runLock } from './migrate.ts';
import {
  applyRows,
  rowDifferences,
  RowsRefused,
  type ActionRow,
  type OperationRow,
  type ReleaseRows,
} from './release-rows.ts';
import { shippedActions } from './test-support/samples.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { openerSql, opens } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const bootstrap = readFileSync(resolve(import.meta.dirname, '../bootstrap.sql'), 'utf8');

/** A database after `roles` and `migrate`. */
async function released(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, bootstrap);
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  return database;
}

const asMigration = (database: string): string => server.url(database, 'rcm_migration');
const [first, second, third] = ['aaaaaaa', 'bbbbbbb', 'ccccccc'];

const operation = (name: string, more: Partial<OperationRow> = {}): OperationRow => ({
  name,
  permissions: ['sample.note.read'],
  agentToolKind: null,
  proof: 'none',
  secondPerson: 'none',
  ...more,
});
const action = (code: string, more: Partial<ActionRow> = {}): ActionRow => ({
  code,
  class: 'view',
  detailKeys: [],
  retired: false,
  ...more,
});
/** The two lists as they stand, each row with the transaction that wrote it. */
const held = (database: string): string[] =>
  ['platform.operation', 'audit.action']
    .flatMap((table) =>
      server.sql(database, `SELECT xmin, t::text FROM ${table} AS t ORDER BY t::text`).split('\n'),
    )
    .filter((line) => line !== '');
/** The same without the transactions. */
const listed = (database: string): string[] =>
  held(database).map((line) => line.slice(line.indexOf('|') + 1));
/** What a step says of the third list when it holds nothing: see `step-kinds.test.ts`. */
const noKinds = { added: 0, changed: 0, removed: 0, left: 0 };
/** The actions that the migrations ship. */
const shippedLines = [
  '(session.ended_at_limit,other,{cause},f)',
  '(session.signed_in,other,{ended_session},f)',
  '(session.sign_in_failed,other,{},f)',
  '(setting.change,change,"{key,version,replaced_version,weakens}",f)',
];

const refusedWith =
  (...problems: string[]) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof RowsRefused, String(error));
    assert.deepEqual(error.problems, problems);
    return true;
  };

const notPermitted = '42501';
/** What the triggers of the list of actions answer. */
const neverTaken = '23001';
const notAllowed = '23514';
const empty = '23502';

const part = (letter: string, length = 32): string => letter.repeat(length);
/** As long as a name may be, in as many parts as it may have. */
const longest = [part('a'), part('b', 16), 'c', part('d', 11)].join('.');

test('operation: the table takes a right row and no other [ADR-006]', async () => {
  const database = await released();
  assert.equal(longest.length, 63);
  const ten = Array.from({ length: 10 }, (_, index) => `sample.may_${String(index)}`);
  const right = {
    name: 'sample.note_read',
    permissions: ['sample.note.read'],
    agent_tool_kind: null,
    release: 'a1b2c3d',
  };
  await connected(server.url(database), async (client) => {
    await inTransaction(client, async () => {
      const taken = (row: object): Promise<string | number> =>
        attempt(client, {
          text: `INSERT INTO platform.operation (name, permissions, agent_tool_kind, release)
                 VALUES ($1, $2, $3, $4)`,
          values: Object.values({ ...right, ...row }),
        });
      const rows: [object, string | number][] = [
        [{}, 1],
        // The name is the key.
        [{}, '23505'],
        [{ name: longest }, 1],
        [{ name: `${longest}d` }, notAllowed],
        [{ name: `sample.${part('n')}` }, 1],
        [{ name: 'a.b' }, 1],
        [{ name: 'a_.b_1' }, 1],
        [{ name: `sample.${part('n', 33)}` }, notAllowed],
        [{ name: `${part('n', 33)}.sample` }, notAllowed],
        [{ name: 'a.b.c.d.e' }, notAllowed],
        [{ name: 'sample' }, notAllowed],
        [{ name: 'sample.' }, notAllowed],
        [{ name: 'Sample.read' }, notAllowed],
        [{ name: 'sample.1read' }, notAllowed],
        [{ name: 'sample.read\n' }, notAllowed],
        // Two underscores stand for a dot in the name of a tool.
        [{ name: 'sample.note__read' }, notAllowed],
        [{ name: null }, empty],
        [{ name: 'p.none', permissions: [] }, 1],
        [{ name: 'p.ten', permissions: ten }, 1],
        [{ name: 'p.alike', permissions: ['a.b', 'a.b.c', 'a.bc'] }, 1],
        [{ name: 'p.eleven', permissions: [...ten, 'sample.may'] }, notAllowed],
        [{ name: 'p.twice', permissions: ['a.b', 'a.b'] }, notAllowed],
        [{ name: 'p.apart', permissions: ['a.b', 'c.d', 'e.f', 'a.b'] }, notAllowed],
        [{ name: 'p.last', permissions: ['c.d', 'a.b', 'a.b'] }, notAllowed],
        [{ name: 'p.word', permissions: ['sample'] }, notAllowed],
        [{ name: 'p.capital', permissions: ['a.b', 'A.b'] }, notAllowed],
        [{ name: 'p.comma', permissions: ['a.b,c.d,'] }, notAllowed],
        // Two codes in one element are not one code.
        [{ name: 'p.two', permissions: ['a.b,c.d'] }, notAllowed],
        [{ name: 'p.empty', permissions: [''] }, notAllowed],
        [{ name: 'p.hole', permissions: ['a.b', null] }, notAllowed],
        [{ name: 'p.null', permissions: null }, empty],
        [{ name: 't.read', agent_tool_kind: 'read' }, 1],
        [{ name: 't.light', agent_tool_kind: 'light_change' }, 1],
        [{ name: 't.work', agent_tool_kind: 'work_change' }, 1],
        [{ name: 't.other', agent_tool_kind: 'change' }, notAllowed],
        [{ name: 't.empty', agent_tool_kind: '' }, notAllowed],
        [{ name: 'r.long', release: '0123456789abcdef0123456789abcdef01234567' }, 1],
        [{ name: 'r.longer', release: '0123456789abcdef0123456789abcdef012345678' }, notAllowed],
        [{ name: 'r.short', release: 'a1b2c3' }, notAllowed],
        [{ name: 'r.dev', release: 'dev' }, notAllowed],
        [{ name: 'r.capital', release: 'A1B2C3D' }, notAllowed],
        [{ name: 'r.letter', release: 'a1b2c3g' }, notAllowed],
        [{ name: 'r.null', release: null }, empty],
      ];
      for (const [row, answer] of rows) {
        assert.equal(await taken(row), answer, JSON.stringify(row));
      }
    });
  });
});

test('operation: an action is in use unless the list says that it is retired [ADR-005]', async () => {
  const database = await released();
  assert.equal(server.sql(database, 'SELECT DISTINCT retired FROM audit.action'), 'f');
  await connected(server.url(database), async (client) => {
    await inTransaction(client, async () => {
      assert.equal(await attempt(client, 'UPDATE audit.action SET retired = NULL'), empty);
    });
  });
});

test('release rows: nobody but the migration login writes the two lists [ADR-003]', async () => {
  const database = await released();
  const tables = {
    'platform.operation': {
      insert: "(name, permissions, release) VALUES ('sample.by_hand', '{}', 'a1b2c3d')",
      update: "release = 'fffffff'",
    },
    'audit.action': {
      insert: "(code, class) VALUES ('sample.by_hand', 'other')",
      update: 'retired = true',
    },
  };
  const writes = Object.entries(tables).flatMap(([table, { insert, update }]) => [
    `INSERT INTO ${table} ${insert}`,
    `UPDATE ${table} SET ${update}`,
    `DELETE FROM ${table}`,
    `TRUNCATE ${table}`,
  ]);
  /** What each write of a login answers, in a transaction that may write, as this role. */
  const answers = (login: string, role = login): Promise<(string | number)[]> =>
    connected(server.url(database, login), (client) =>
      inTransaction(client, async () => {
        await client.query('SET TRANSACTION READ WRITE');
        if (role !== login) await client.query(`SET LOCAL ROLE ${role}`);
        const given: (string | number)[] = [];
        for (const write of writes) given.push(await attempt(client, write));
        return given;
      }),
    );
  const refused = writes.map(() => notPermitted);
  assert.deepEqual(await answers('rcm_application'), refused);
  assert.deepEqual(await answers('rcm_emergency'), refused);
  // The migration login holds no right of its own on either, and two of the owners none.
  assert.deepEqual(await answers('rcm_migration'), refused);
  assert.deepEqual(await answers('rcm_migration', 'rcm_owner_audit'), refused);
  assert.deepEqual(await answers('rcm_migration', 'rcm_owner_scope'), refused);
  // It may act as the owner of tables, and only so are the lists written. The list of
  // actions holds the four that migrations shipped; events refer to it, so nobody at all
  // empties it.
  assert.deepEqual(await answers('rcm_migration', 'rcm_owner_tables'), [
    1,
    1,
    1,
    0,
    1,
    5,
    neverTaken,
    '0A000',
  ]);
  for (const login of ['rcm_application', 'rcm_emergency']) {
    await connected(server.url(database, login), (client) =>
      inTransaction(client, async () => {
        for (const role of ['rcm_owner_tables', 'rcm_migration']) {
          assert.equal(await attempt(client, `SET LOCAL ROLE ${role}`), notPermitted, login);
        }
        // Both read the operations.
        assert.equal(await attempt(client, 'SELECT * FROM platform.operation'), 0);
      }),
    );
  }
});

test('action list: plain SQL cannot change what old events mean, not even as the owner [ADR-005]', async () => {
  const database = await released();
  await applyRows(
    asMigration(database),
    {
      stepKinds: [],
      operations: [],
      actions: [
        ...shippedActions,
        action('note.viewed', { detailKeys: ['count', 'filter'] }),
        action('note.gone', { retired: true }),
      ],
    },
    first,
  );
  const ofViewed = (set: string): string =>
    `UPDATE audit.action SET ${set} WHERE code = 'note.viewed'`;
  const refused = [
    ofViewed("class = 'list'"),
    ofViewed("code = 'note.seen'"),
    ofViewed("detail_keys = '{count}'"),
    ofViewed("detail_keys = '{}'"),
    // One more does not make up for one fewer.
    ofViewed("detail_keys = '{count,since,kind}'"),
    ofViewed("retired = true, class = 'other'"),
    "UPDATE audit.action SET retired = false WHERE code = 'note.gone'",
    "DELETE FROM audit.action WHERE code = 'note.viewed'",
    // Retired is not gone: old events carry it.
    "DELETE FROM audit.action WHERE code = 'note.gone'",
    // This would empty the trail too.
    'TRUNCATE audit.action CASCADE',
    // By ways round.
    `INSERT INTO audit.action (code, class) VALUES ('note.viewed', 'list')
     ON CONFLICT (code) DO UPDATE SET class = EXCLUDED.class`,
    `MERGE INTO audit.action AS a USING (VALUES ('note.viewed')) AS g (code) ON a.code = g.code
     WHEN MATCHED THEN DELETE`,
    'UPDATE audit.action SET retired = NOT retired',
  ];
  const taken = [
    ofViewed("detail_keys = '{since,filter,count}'"),
    ofViewed('code = code, class = class, detail_keys = detail_keys, retired = retired'),
    ofViewed('retired = true'),
    "UPDATE audit.action SET detail_keys = '{kind}' WHERE code = 'note.gone'",
    "INSERT INTO audit.action (code, class) VALUES ('note.added', 'change')",
  ];
  const before = held(database);
  // The login that takes the step, and a superuser that puts its own rights down.
  for (const url of [asMigration(database), server.url(database)]) {
    await connected(url, (client) =>
      inTransaction(client, async () => {
        await client.query('SET LOCAL ROLE rcm_owner_tables');
        for (const sql of refused) assert.equal(await attempt(client, sql), neverTaken, sql);
        for (const sql of taken) assert.equal(await attempt(client, sql), 1, sql);
      }),
    );
  }
  assert.deepEqual(held(database), before);
  // A superuser who means it may repair the list.
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      for (const sql of [
        ofViewed("class = 'list'"),
        ofViewed("detail_keys = '{}'"),
        "DELETE FROM audit.action WHERE code = 'note.gone'",
      ]) {
        assert.equal(await attempt(client, sql), 1, sql);
      }
      const { rows } = await client.query("SELECT FROM audit.action WHERE code = 'note.gone'");
      assert.equal(rows.length, 0);
    }),
  );
});

test('release rows: after the step the database holds the list, and nothing else [ADR-006]', async () => {
  const database = await released();
  const url = asMigration(database);
  const rows: ReleaseRows = {
    stepKinds: [],
    operations: [
      operation('sample.note_read'),
      operation('sample.note_add', {
        permissions: ['sample.note.add', 'sample.note.read'],
        agentToolKind: 'light_change',
      }),
      operation('sample.note_open', { permissions: [] }),
      operation('sample.note_old'),
    ],
    actions: [...shippedActions, action('note.viewed'), action('note.gone', { retired: true })],
  };
  assert.deepEqual(await applyRows(url, rows, first), {
    actions: { added: 2, extended: 0, retired: 0, left: 4 },
    operations: { added: 4, changed: 0, removed: 0, left: 0 },
    stepKinds: noKinds,
  });
  const actions = ['(note.gone,view,{},t)', '(note.viewed,view,{},f)', ...shippedLines];
  assert.deepEqual(listed(database), [
    '(sample.note_add,"{sample.note.add,sample.note.read}",light_change,aaaaaaa,none,none)',
    '(sample.note_old,{sample.note.read},,aaaaaaa,none,none)',
    '(sample.note_open,{},,aaaaaaa,none,none)',
    '(sample.note_read,{sample.note.read},,aaaaaaa,none,none)',
    ...actions,
  ]);
  assert.deepEqual(await rowDifferences(url, rows), []);

  // One is new, one has another permission, one is another tool, one is gone, one is as it was.
  const next: ReleaseRows = {
    stepKinds: [],
    operations: [
      operation('sample.note_read', { permissions: ['sample.note.see'] }),
      operation('sample.note_add', {
        permissions: ['sample.note.add', 'sample.note.read'],
        agentToolKind: 'work_change',
      }),
      operation('sample.note_open', { permissions: [] }),
      operation('sample.note_new'),
    ],
    actions: rows.actions,
  };
  assert.deepEqual(await applyRows(url, next, second), {
    actions: { added: 0, extended: 0, retired: 0, left: 6 },
    operations: { added: 1, changed: 2, removed: 1, left: 1 },
    stepKinds: noKinds,
  });
  assert.deepEqual(listed(database), [
    '(sample.note_add,"{sample.note.add,sample.note.read}",work_change,bbbbbbb,none,none)',
    '(sample.note_new,{sample.note.read},,bbbbbbb,none,none)',
    '(sample.note_open,{},,aaaaaaa,none,none)',
    '(sample.note_read,{sample.note.see},,bbbbbbb,none,none)',
    ...actions,
  ]);

  // The order of the permissions is a part of the row, and so is a tool that is none again.
  const last = {
    stepKinds: [],
    operations: next.operations.map((row) =>
      row.name === 'sample.note_add'
        ? operation(row.name, { permissions: ['sample.note.read', 'sample.note.add'] })
        : row,
    ),
    actions: rows.actions,
  };
  assert.deepEqual((await applyRows(url, last, third)).operations, {
    ...{ added: 0, changed: 1, removed: 0, left: 3 },
  });
  assert.equal(
    listed(database)[0],
    '(sample.note_add,"{sample.note.read,sample.note.add}",,ccccccc,none,none)',
  );

  // And a list without an operation leaves none.
  assert.deepEqual((await applyRows(url, { ...last, operations: [] }, third)).operations, {
    ...{ added: 0, changed: 0, removed: 4, left: 0 },
  });
  assert.deepEqual(listed(database), actions);
});

test('release rows: an action is added or retired, never changed in kind or dropped [ADR-005]', async () => {
  const database = await released();
  const url = asMigration(database);
  const apply = (...actions: ActionRow[]): ReturnType<typeof applyRows> =>
    // An operation that is new: a refusal keeps it out too.
    applyRows(url, { stepKinds: [], operations: [operation('sample.note_read')], actions }, first);
  const viewed = action('note.viewed', { detailKeys: ['count', 'filter'] });
  await applyRows(
    url,
    { stepKinds: [], operations: [], actions: [...shippedActions, viewed] },
    first,
  );

  const before = held(database);
  const refused = async (rows: ActionRow[], ...problems: string[]): Promise<void> => {
    await assert.rejects(apply(...rows), refusedWith(...problems));
    assert.deepEqual(held(database), before);
  };
  const ofAnotherClass =
    'action note.viewed: it is of another class than before: give what it means now a code of its own';
  const without = (key: string): string =>
    `action note.viewed: its detail key ${key} is gone: old events hold it, so leave it on the list`;
  const dropped = (code: string): string =>
    `action ${code}: it is not on the list any more: declare it with retired: true`;
  const inUseAgain =
    'action note.viewed: it was retired and is in use again: give what is new a code of its own';
  await refused([...shippedActions, { ...viewed, class: 'list' }], ofAnotherClass);
  await refused(
    [...shippedActions, { ...viewed, detailKeys: ['filter', 'since'] }],
    without('count'),
  );
  await refused([...shippedActions], dropped('note.viewed'));
  // Everything that is wrong at once, in order. Nor does retiring one let anything else pass.
  await refused(
    [{ ...viewed, class: 'export', detailKeys: [], retired: true }],
    ofAnotherClass,
    without('count'),
    without('filter'),
    dropped('session.ended_at_limit'),
    dropped('session.sign_in_failed'),
    dropped('session.signed_in'),
    dropped('setting.change'),
  );

  // Grown, and in another order: the new keys come, and the old ones stay.
  const grown = { ...viewed, detailKeys: ['since', 'filter', 'count'] };
  assert.deepEqual((await apply(...shippedActions, grown)).actions, {
    ...{ added: 0, extended: 1, retired: 0, left: 4 },
  });
  assert.deepEqual(listed(database).slice(1), [
    '(note.viewed,view,"{since,filter,count}",f)',
    ...shippedLines,
  ]);
  // The order alone is no difference.
  const grownRow = held(database);
  assert.deepEqual(
    (await apply(...shippedActions, { ...viewed, detailKeys: ['count', 'filter', 'since'] }))
      .actions,
    {
      ...{ added: 0, extended: 0, retired: 0, left: 5 },
    },
  );
  assert.deepEqual(held(database), grownRow);

  // Retired, with a key more at once; then never in use again.
  const retired = { ...grown, detailKeys: [...grown.detailKeys, 'kind'], retired: true };
  assert.deepEqual((await apply(...shippedActions, retired)).actions, {
    ...{ added: 0, extended: 1, retired: 1, left: 4 },
  });
  assert.deepEqual(listed(database).slice(1), [
    '(note.viewed,view,"{since,filter,count,kind}",t)',
    ...shippedLines,
  ]);
  const after = held(database);
  await assert.rejects(
    apply(...shippedActions, { ...retired, retired: false }),
    refusedWith(inUseAgain),
  );
  assert.deepEqual(held(database), after);
  assert.deepEqual((await apply(...shippedActions, retired)).actions, {
    ...{ added: 0, extended: 0, retired: 0, left: 5 },
  });
  // It stays among the rows: retired is not dropped.
  await assert.rejects(apply(...shippedActions), refusedWith(dropped('note.viewed')));
  assert.deepEqual(held(database), after);
});

test('release rows: nobody but the migration login takes the step [ADR-003]', async () => {
  const database = await released();
  const rows = {
    stepKinds: [],
    operations: [operation('sample.note_read')],
    actions: shippedActions,
  };
  const before = held(database);
  const superuser = server.url(database);
  await connected(superuser, async (other) => {
    // Refused at once, while whoever may take the step would wait for its turn.
    await other.query('SELECT pg_advisory_lock($1)', [runLock]);
    for (const address of [
      superuser,
      server.url(database, 'rcm_application'),
      server.url(database, 'rcm_emergency'),
      // Neither a superuser that stands in for it, nor itself as an owner.
      `${superuser}?options=-c%20role=rcm_migration`,
      `${asMigration(database)}?options=-c%20role=rcm_owner_tables`,
    ]) {
      await assert.rejects(
        applyRows(address, rows, first, { waitForRunMs: 1, signal: AbortSignal.timeout(20_000) }),
        NotTheMigrationLogin,
        address,
      );
    }
  });
  assert.deepEqual(held(database), before);
  // The check reads, and only as one of the two that a release has.
  for (const login of ['rcm_application', 'rcm_emergency']) {
    await assert.rejects(
      rowDifferences(server.url(database, login), rows),
      NotTheMigrationLogin,
      login,
    );
  }
});

/** Waits until the database says so, and fails after a while. */
async function until(database: string, condition: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (server.sql(database, `SELECT ${condition}`) !== 't') {
    assert.ok(Date.now() < deadline, `it did not come: ${condition}`);
    await pause(50);
  }
}
const isWaiting = (what: string): string =>
  `EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database()
             AND usename = 'rcm_migration' AND ${what})`;

test('release rows: the step is whole or not at all, and a second run changes nothing [NFR-OPS]', async (t) => {
  const database = await released();
  const url = asMigration(database);
  const sql = (text: string): string => server.sql(database, text);
  // As many as may be, in the order of their names.
  const names = Array.from({ length: 5000 }, (_, n) => `sample.op_${String(n).padStart(4, '0')}`);
  const large = {
    stepKinds: [],
    operations: names.map((name) => operation(name)),
    actions: shippedActions,
  };
  const small = {
    stepKinds: [],
    operations: [operation('sample.gone'), operation('sample.op_0000', { permissions: [] })],
    actions: [...shippedActions, action('note.viewed')],
  };
  await applyRows(url, small, first);
  const before = held(database);
  // It adds, extends and retires actions, and adds, changes and removes operations.
  const next: ReleaseRows = {
    stepKinds: [],
    operations: large.operations,
    actions: [...shippedActions, action('note.viewed', { retired: true }), action('note.added')],
  };

  // A failure at each stage: at one row in the middle, and at the very end.
  sql(`CREATE FUNCTION public.fails() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'ZZ001'; END $$;
       CREATE FUNCTION public.rests() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN PERFORM pg_catalog.pg_sleep(45); RETURN NULL; END $$`);
  const during = async (trigger: string, table: string, work: () => Promise<void>) => {
    sql(`CREATE ${trigger}`);
    await work();
    // Until what was ended is gone, this waits.
    sql(`DROP TRIGGER stage ON ${table}`);
    assert.deepEqual(held(database), before, trigger);
  };
  for (const [table, event] of [
    ['audit.action', 'AFTER INSERT ON audit.action'],
    ['audit.action', 'AFTER UPDATE ON audit.action'],
    ['platform.operation', 'AFTER DELETE ON platform.operation'],
    ['platform.operation', 'AFTER UPDATE ON platform.operation'],
  ] as const) {
    await during(`TRIGGER stage ${event} FOR EACH ROW EXECUTE FUNCTION public.fails()`, table, () =>
      assert.rejects(applyRows(url, next, second), { code: 'ZZ001' }),
    );
  }
  const atThe3000th =
    "FOR EACH ROW WHEN (NEW.name = 'sample.op_2999') EXECUTE FUNCTION public.fails()";
  await during(
    `TRIGGER stage AFTER INSERT ON platform.operation ${atThe3000th}`,
    'platform.operation',
    () => assert.rejects(applyRows(url, next, second), { code: 'ZZ001' }),
  );
  await during(
    `CONSTRAINT TRIGGER stage AFTER INSERT ON platform.operation DEFERRABLE INITIALLY DEFERRED ${atThe3000th}`,
    'platform.operation',
    () => assert.rejects(applyRows(url, next, second), { code: 'ZZ001' }),
  );
  // One wrong row late in a large list.
  const many = Array.from({ length: 3000 }, (_, n) => action(`note.act_${String(n)}`));
  await assert.rejects(
    applyRows(
      url,
      { ...next, actions: [...many, ...shippedActions, action('note.viewed', { class: 'list' })] },
      second,
    ),
    RowsRefused,
  );
  assert.deepEqual(held(database), before);

  // It rests for less than a statement of the login may take: a step that nobody cuts ends well.
  // Cut in the last stage, by the server and by whoever asked for it. The step holds the
  // lock of a migration run all the while.
  const resting =
    'TRIGGER stage AFTER INSERT ON platform.operation EXECUTE FUNCTION public.rests()';
  await during(resting, 'platform.operation', async () => {
    const step = applyRows(url, next, second);
    const ended = assert.rejects(step);
    await until(database, isWaiting("wait_event = 'PgSleep'"));
    await assert.rejects(
      migrate({ url, folder: migrationsFolder, waitForRunMs: 1 }),
      AnotherRunIsActive,
    );
    sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event = 'PgSleep'`);
    await ended;
  });
  await during(resting, 'platform.operation', async () => {
    const limit = new AbortController();
    const ended = assert.rejects(applyRows(url, next, second, { signal: limit.signal }));
    await until(database, isWaiting("wait_event = 'PgSleep'"));
    limit.abort();
    await ended;
  });

  // Then it goes through, and a second run writes nothing, not even the same.
  const begun = Date.now();
  assert.deepEqual(await applyRows(url, next, second), {
    actions: { added: 1, extended: 0, retired: 1, left: 4 },
    operations: { added: 4999, changed: 1, removed: 1, left: 0 },
    stepKinds: noKinds,
  });
  t.diagnostic(`5,000 operations in ${String(Date.now() - begun)} ms`);
  const whole = held(database);
  assert.equal(whole.length, 5006);
  assert.deepEqual(await applyRows(url, next, third), {
    actions: { added: 0, extended: 0, retired: 0, left: 6 },
    operations: { added: 0, changed: 0, removed: 0, left: 5000 },
    stepKinds: noKinds,
  });
  assert.deepEqual(held(database), whole);
});

test('release rows: a step waits for a migration run and for another step [NFR-OPS]', async () => {
  const database = await released();
  const url = asMigration(database);
  const rows = {
    stepKinds: [],
    operations: [operation('sample.note_read')],
    actions: shippedActions,
  };
  const before = held(database);
  await connected(server.url(database), async (other) => {
    await other.query('SELECT pg_advisory_lock($1)', [runLock]);
    await assert.rejects(applyRows(url, rows, first, { waitForRunMs: 1 }), AnotherRunIsActive);
    assert.deepEqual(held(database), before);
    const step = applyRows(url, rows, first);
    await until(database, isWaiting("wait_event_type = 'Lock' AND wait_event = 'advisory'"));
    assert.deepEqual(held(database), before);
    await other.query('SELECT pg_advisory_unlock($1)', [runLock]);
    assert.equal((await step).operations.added, 1);
  });

  // Two at once: one after the other, and the second finds nothing to do.
  const next = { ...rows, operations: [...rows.operations, operation('sample.note_add')] };
  const both = await Promise.all([applyRows(url, next, second), applyRows(url, next, second)]);
  assert.deepEqual(both.map(({ operations }) => operations.added).sort(), [0, 1]);
  assert.deepEqual(both.map(({ operations }) => operations.left).sort(), [1, 2]);
});

test('release rows: the check names each difference and writes nothing [NFR-OPS]', async () => {
  const database = await released();
  const rows: ReleaseRows = {
    stepKinds: [],
    operations: [
      operation('sample.a'),
      operation('sample.b'),
      operation('sample.c'),
      operation('sample.d'),
    ],
    actions: [
      ...shippedActions,
      action('note.a', { detailKeys: ['one', 'two'] }),
      action('note.b'),
      action('note.c'),
      action('note.d'),
      action('note.e', { retired: true }),
    ],
  };
  await applyRows(asMigration(database), rows, first);
  const other: ReleaseRows = {
    stepKinds: [],
    operations: [
      operation('sample.a'),
      operation('sample.b', { permissions: ['sample.note.see'] }),
      operation('sample.c', { agentToolKind: 'read' }),
      operation('sample.e'),
    ],
    actions: [
      // In another order: no difference.
      action('note.a', { detailKeys: ['two', 'one'] }),
      action('note.b', { class: 'list' }),
      action('note.c', { detailKeys: ['one'] }),
      action('note.d', { retired: true }),
      action('note.e'),
      action('note.f'),
    ],
  };
  const before = held(database);
  for (const url of [asMigration(database), server.url(database)]) {
    assert.deepEqual(await rowDifferences(url, rows), []);
    assert.deepEqual(await rowDifferences(url, other), [
      { kind: 'action differs', name: 'note.b' },
      { kind: 'action differs', name: 'note.c' },
      { kind: 'action differs', name: 'note.e' },
      { kind: 'action missing', name: 'note.f' },
      { kind: 'action not in the list', name: 'session.ended_at_limit' },
      { kind: 'action not in the list', name: 'session.sign_in_failed' },
      { kind: 'action not in the list', name: 'session.signed_in' },
      { kind: 'action not in the list', name: 'setting.change' },
      { kind: 'action not retired', name: 'note.d' },
      { kind: 'operation differs', name: 'sample.b' },
      { kind: 'operation differs', name: 'sample.c' },
      { kind: 'operation missing', name: 'sample.e' },
      { kind: 'operation not in the list', name: 'sample.d' },
    ]);
  }
  // A key fewer differs as a key more does.
  const fewer = rows.actions.map((row) =>
    row.code === 'note.a' ? { ...row, detailKeys: ['one'] } : row,
  );
  assert.deepEqual(await rowDifferences(asMigration(database), { ...rows, actions: fewer }), [
    { kind: 'action differs', name: 'note.a' },
  ]);
  assert.deepEqual(held(database), before);
});

test('release rows: a row of a wrong form is told before anything is sent [ADR-006]', async () => {
  // Nobody is there: whoever asked the database would be told that it was not reached.
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  const right = operation('sample.note_read');
  const fine = action('note.viewed');
  const operations = (...rows: unknown[]) => ({ stepKinds: [], operations: rows, actions: [fine] });
  const actions = (...rows: unknown[]) => ({ stepKinds: [], operations: [right], actions: rows });
  const many = Array.from({ length: 5001 }, (_, n) => operation(`sample.op_${String(n)}`));
  const ten = Array.from({ length: 10 }, (_, n) => `sample.may_${String(n)}`);
  const holed = Object.assign(new Array<string>(2), { 0: 'sample.may' });
  const wrong: [string, unknown][] = [
    ['no list of operations', { stepKinds: [], operations: 'sample.note_read', actions: [] }],
    ['a list that only looks like one', { stepKinds: [], operations: { length: 0 }, actions: [] }],
    ['no list of actions', { stepKinds: [], operations: [], actions: undefined }],
    ['no list of step kinds', { operations: [], actions: [] }],
    ['no operation', operations(null)],
    ['a hole', operations(...(new Array(1) as unknown[]))],
    ['a text', operations('sample.note_read')],
    ['too many', operations(...many)],
    ['twice', operations(right, operation('sample.note_add'), right)],
    ['a capital', operations({ ...right, name: 'Sample.note_read' })],
    ['one part', operations({ ...right, name: 'sample' })],
    ['five parts', operations({ ...right, name: 'a.b.c.d.e' })],
    ['two underscores', operations({ ...right, name: 'sample.note__read' })],
    ['a long part', operations({ ...right, name: `sample.${part('n', 33)}` })],
    ['a long first part', operations({ ...right, name: `${part('n', 33)}.sample` })],
    ['a long name', operations({ ...right, name: `${longest}d` })],
    ['a line more', operations({ ...right, name: 'sample.note_read\n' })],
    ['no name', operations({ ...right, name: ['sample.note_read'] })],
    ['no list of permissions', operations({ ...right, permissions: 'sample.may' })],
    ['a permission twice', operations({ ...right, permissions: ['a.b', 'c.d', 'a.b'] })],
    ['eleven permissions', operations({ ...right, permissions: [...ten, 'sample.may'] })],
    ['a permission of one word', operations({ ...right, permissions: ['sample'] })],
    ['a permission that is a number', operations({ ...right, permissions: [7] })],
    ['a hole among them', operations({ ...right, permissions: holed })],
    ['another kind of tool', operations({ ...right, agentToolKind: 'change' })],
    ['a tool that is left out', operations({ ...right, agentToolKind: undefined })],
    ['another proof', operations({ ...right, proof: 'recent' })],
    ['a proof that is no text', operations({ ...right, proof: false })],
    ['another second person', operations({ ...right, secondPerson: 'change_request' })],
    ['no action', actions(fine, 7)],
    ['an action twice', actions(fine, fine)],
    ['a code with a capital', actions({ ...fine, code: 'Note.viewed' })],
    ['a long code', actions({ ...fine, code: part('n', 64) })],
    ['another class', actions({ ...fine, class: 'read' })],
    ['no list of keys', actions({ ...fine, detailKeys: null })],
    ['a key with a dot', actions({ ...fine, detailKeys: ['a.b'] })],
    ['a long key', actions({ ...fine, detailKeys: [part('k', 64)] })],
    ['a key twice', actions({ ...fine, detailKeys: ['one', 'one'] })],
    ['neither retired nor not', actions({ ...fine, retired: undefined })],
    ['retired as a text', actions({ ...fine, retired: 'false' })],
  ];
  for (const [what, rows] of wrong) {
    const given = rows as ReleaseRows;
    await assert.rejects(applyRows(nowhere, given, first), TypeError, what);
    await assert.rejects(rowDifferences(nowhere, given), TypeError, what);
  }
  for (const release of [
    'dev',
    '',
    'a1b2c3',
    'A1B2C3D',
    `${first}\n`,
    part('a', 41),
    undefined,
  ] as string[]) {
    await assert.rejects(
      applyRows(nowhere, { stepKinds: [], operations: [right], actions: [fine] }, release),
      TypeError,
      release,
    );
  }
  // What the problem says holds the place of a row and the rule, and nothing of the row.
  const told = async (rows: object, message: string) => {
    await assert.rejects(rowDifferences(nowhere, rows as ReleaseRows), { message });
  };
  const words = 'Kept Out';
  await told(operations(right, words), 'operation 2 is not a row');
  await told(
    operations(right, { ...right, name: words }),
    'operation 2: its name is not area.verb of at most 63 characters',
  );
  await told(
    operations({ ...right, permissions: [words] }),
    'operation 1: its permissions are not at most 10 codes, each named once',
  );
  await told(
    operations({ ...right, agentToolKind: words }),
    'operation 1: its agentToolKind is not null, read, light_change or work_change',
  );
  await told(operations({ ...right, proof: words }), 'operation 1: its proof is not null or none');
  await told(
    operations({ ...right, secondPerson: words }),
    'operation 1: its secondPerson is not null or none',
  );
  await told(
    actions(fine, { ...fine, code: words }),
    'action 2: its code is not of small letters, digits, dots and underscores, at most 63',
  );
  await told(
    actions({ ...fine, class: words }),
    'action 1: its class is not change, view, list, export or other',
  );
  await told(
    actions({ ...fine, detailKeys: [words] }),
    'action 1: its detailKeys are not keys of at most 63 characters, each named once',
  );
  await told(actions({ ...fine, retired: 1 }), 'action 1: its retired is not a yes or no');
  await told(operations(...many), 'there are more than 5000 operations');
  await told(operations(right, right), 'the list names an operation twice');

  // The longest that are right.
  const database = await released();
  const rows: ReleaseRows = {
    stepKinds: [],
    operations: [operation(longest, { permissions: ten })],
    actions: [...shippedActions, action(part('n', 63), { detailKeys: [part('k', 63)] })],
  };
  await applyRows(asMigration(database), rows, part('a', 40));
  assert.deepEqual(await rowDifferences(asMigration(database), rows), []);
});

test('release rows: an event takes a new action right after the step, and a retired one still [ADR-005]', async () => {
  const database = await released();
  const [firm, account] = ['0a', 'c1'].map((end) => `0193a000-0000-7000-8000-0000000000${end}`);
  server.sql(database, openerSql);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${String(firm)}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state)
     VALUES ('${String(account)}', '${String(firm)}', 'firm_user', 'active')`,
  );
  const session = randomUUID();
  const write = (code: string): Promise<string | number> =>
    connected(server.url(database, 'rcm_application'), (client) =>
      inTransaction(client, async () => {
        await client.query(
          opens({ firm: String(firm), account: String(account), all: true, session }),
        );
        return attempt(client, {
          text: "SELECT platform.audit_append(action => $1, outcome => 'done', session => $2)",
          values: [code, session],
        });
      }),
    );
  const notOnTheList = '23503';
  assert.equal(await write('note.viewed'), notOnTheList);
  const url = asMigration(database);
  await applyRows(
    url,
    { stepKinds: [], operations: [], actions: [...shippedActions, action('note.viewed')] },
    first,
  );
  assert.equal(await write('note.viewed'), 1);
  assert.equal(await write('note.never'), notOnTheList);
  const retired = action('note.viewed', { retired: true });
  await applyRows(
    url,
    { stepKinds: [], operations: [], actions: [...shippedActions, retired] },
    second,
  );
  assert.equal(await write('note.viewed'), 1);
});

test('release rows: the check sees the lists as of one moment, and cannot write [NFR-OPS]', async () => {
  const database = await released();
  const rows: ReleaseRows = {
    stepKinds: [],
    operations: [operation('sample.note_read')],
    actions: shippedActions,
  };
  await applyRows(asMigration(database), rows, first);
  const url = server.url(database);
  // Something else commits between the two reads: the second read waits until it has.
  await connected(url, async (other) => {
    await other.query('BEGIN');
    await other.query('LOCK TABLE audit.action IN ACCESS EXCLUSIVE MODE');
    await other.query("INSERT INTO audit.action (code, class) VALUES ('note.new', 'view')");
    const check = rowDifferences(url, rows);
    await until(
      database,
      `EXISTS (SELECT FROM pg_locks WHERE relation = 'audit.action'::regclass AND NOT granted)`,
    );
    await other.query('COMMIT');
    assert.deepEqual(await check, []);
  });
  assert.deepEqual(await rowDifferences(url, rows), [
    { kind: 'action not in the list', name: 'note.new' },
  ]);

  // The database refuses whatever would write while the check reads: here the list tries to.
  server.sql(
    database,
    `ALTER TABLE platform.operation RENAME TO operation_kept;
     CREATE FUNCTION public.writes() RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
       AS $$ BEGIN UPDATE platform.operation_kept SET release = 'fffffff'; RETURN true; END $$;
     CREATE VIEW platform.operation AS SELECT * FROM platform.operation_kept WHERE public.writes();
     GRANT SELECT ON platform.operation TO rcm_owner_tables`,
  );
  await assert.rejects(rowDifferences(url, rows), { code: '25006' });
  assert.equal(server.sql(database, 'SELECT release FROM platform.operation_kept'), first);
});

test('operation: a proof and a second person are none, or not known [ADR-014, LD-189]', async () => {
  const database = await released();
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      const taken = (name: string, proof: string | null, second: string | null) =>
        attempt(client, {
          text: `INSERT INTO platform.operation (name, permissions, release, proof, second_person)
                 VALUES ($1, '{}', 'a1b2c3d', $2, $3)`,
          values: [name, proof, second],
        });
      assert.equal(await taken('a.b', 'none', 'none'), 1);
      assert.equal(await taken('a.c', null, null), 1);
      for (const word of ['', 'None', 'recent', 'new', 'change_request', 'none\n']) {
        assert.equal(await taken('a.d', word, 'none'), notAllowed, word);
        assert.equal(await taken('a.d', 'none', word), notAllowed, word);
      }
    }),
  );
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FROM pg_constraint
        WHERE conname IN ('operation_proof', 'operation_second_person') AND convalidated`,
    ),
    '2',
  );
});

test('release rows: the step fills the proof and the second person, and the check names a row that differs [ADR-014, LD-189]', async () => {
  const database = await released();
  const url = asMigration(database);
  const asOwner = (sql: string): Promise<void> =>
    connected(url, async (client) => {
      await client.query(`BEGIN; SET LOCAL ROLE rcm_owner_tables; ${sql}; COMMIT`);
    });
  // What the step of the release before this one sends: it knows neither column.
  await asOwner(
    `INSERT INTO platform.operation (name, permissions, agent_tool_kind, release)
     VALUES ('sample.a', '{sample.note.read}', NULL, '${first}'),
            ('sample.b', '{sample.note.read}', NULL, '${first}')`,
  );
  const lines = (): string[] => listed(database).filter((line) => line.startsWith('(sample.'));
  assert.deepEqual(lines(), [
    '(sample.a,{sample.note.read},,aaaaaaa,,)',
    '(sample.b,{sample.note.read},,aaaaaaa,,)',
  ]);
  const wanted: ReleaseRows = {
    stepKinds: [],
    operations: [operation('sample.a'), operation('sample.b')],
    actions: shippedActions,
  };
  assert.deepEqual(await rowDifferences(url, wanted), [
    { kind: 'operation differs', name: 'sample.a' },
    { kind: 'operation differs', name: 'sample.b' },
  ]);
  assert.deepEqual((await applyRows(url, wanted, second)).operations, {
    ...{ added: 0, changed: 2, removed: 0, left: 0 },
  });
  const filled = [
    '(sample.a,{sample.note.read},,bbbbbbb,none,none)',
    '(sample.b,{sample.note.read},,bbbbbbb,none,none)',
  ];
  assert.deepEqual(lines(), filled);
  for (const column of ['proof', 'second_person']) {
    server.sql(database, `UPDATE platform.operation SET ${column} = NULL WHERE name = 'sample.b'`);
    assert.deepEqual(
      await rowDifferences(url, wanted),
      [{ kind: 'operation differs', name: 'sample.b' }],
      column,
    );
    assert.equal((await applyRows(url, wanted, second)).operations.changed, 1);
    assert.deepEqual(lines(), filled);
  }
  // On rows that are filled, that older step leaves what it does not know.
  await asOwner(
    "UPDATE platform.operation SET permissions = '{sample.other}' WHERE name = 'sample.a'",
  );
  assert.equal(lines()[0], '(sample.a,{sample.other},,bbbbbbb,none,none)');
  // A row that does not say is kept as one that does not say.
  const { name, permissions, agentToolKind } = operation('sample.a');
  const silent = { ...wanted, operations: [{ name, permissions, agentToolKind }] };
  await applyRows(url, silent, third);
  assert.deepEqual(lines(), ['(sample.a,{sample.note.read},,ccccccc,,)']);
  assert.deepEqual(await rowDifferences(url, silent), []);
});
