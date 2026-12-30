import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { migrationsFolder } from './files.ts';
import { migrate, NotTheMigrationLogin } from './migrate.ts';
import {
  applyRows,
  rowDifferences,
  RowsRefused,
  type AccessRows,
  type OperationRow,
  type PermissionRow,
  type ReleaseRows,
  type RoleCellRow,
} from './release-rows.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { shippedActions } from './test-support/samples.ts';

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

const permission = (name: string, more: Partial<PermissionRow> = {}): PermissionRow => ({
  name,
  group: 'work',
  dataClass: 'C3',
  grantable: 'yes',
  agent: false,
  secondPerson: false,
  allows: 'Invented',
  ...more,
});
/** `role permission mark`, with `two` behind it where a second person must confirm. */
const cells = (...lines: string[]): RoleCellRow[] =>
  lines.map((line) => {
    const [role = '', name = '', mark = '', people] = line.split(' ');
    return { role, permission: name, mark, secondPerson: people === 'two' };
  });
const cellLines = [
  'biller claim.read assigned',
  'biller claim.work assigned',
  'client_user account.see own',
  'manager account.see own',
  'manager claim.close team',
  'manager claim.read firm',
  'manager claim.work assigned two',
  'support account.see own',
  'support console.run platform two',
];
const lists: AccessRows = {
  permissions: [
    permission('account.see', { group: 'own', grantable: 'no', agent: true }),
    permission('claim.close'),
    permission('claim.read', { group: 'read', dataClass: 'C4' }),
    permission('claim.work', { secondPerson: true }),
    permission('console.run', { group: 'operator', grantable: 'no' }),
  ],
  roles: [
    { code: 'biller', side: 'firm', name: 'Biller' },
    { code: 'client_user', side: 'client', name: 'Client user' },
    { code: 'manager', side: 'firm', name: 'Manager' },
    { code: 'support', side: 'operator', name: 'Support' },
  ],
  cells: cells(...cellLines),
};
const withCells = (...lines: string[]): AccessRows => ({ ...lists, cells: cells(...lines) });
const withPermission = (name: string, more: Partial<PermissionRow>): AccessRows => ({
  ...lists,
  permissions: lists.permissions.map((row) => (row.name === name ? { ...row, ...more } : row)),
});

/** The rows of a release with these lists, and the actions that the migrations ship. */
const withAccess = (access?: AccessRows, ...operations: OperationRow[]): ReleaseRows => ({
  operations,
  actions: shippedActions,
  stepKinds: [],
  ...(access === undefined ? {} : { access }),
});
const operation = (name: string, ...permissions: string[]): OperationRow => ({
  ...{ name, permissions, agentToolKind: null, proof: 'none', secondPerson: 'none' },
});
const applied = async (database: string, access: AccessRows, release: string) =>
  (await applyRows(asMigration(database), withAccess(access), release)).access;

const five = ['permission_key', 'permission', 'role_key', 'role', 'role_permission'];
/** Every row of the five tables, each with the transaction that wrote it. */
const held = (database: string): string[] =>
  five.map((table) =>
    server.sql(database, `SELECT xmin, t FROM identity.${table} AS t ORDER BY t::text`),
  );
const linesOf = (database: string, sql: string): string[] =>
  server
    .sql(database, sql)
    .split('\n')
    .filter((line) => line !== '');
/** The versions of the permissions, as `name version state release widest`. */
const permissionsIn = (database: string): string[] =>
  linesOf(
    database,
    `SELECT concat_ws(' ', name, version, state, release, coalesce(widest_scope, 'null'))
       FROM identity.permission ORDER BY name, version`,
  );
/** The versions of the roles, as `code version state release`. */
const rolesIn = (database: string): string[] =>
  linesOf(
    database,
    `SELECT concat_ws(' ', code, version, state, release) FROM identity.role ORDER BY code, version`,
  );
/** The cells of a version, each with the version of the permission it points at. */
const cellsIn = (database: string, role: string, version: number): string[] =>
  linesOf(
    database,
    `SELECT concat_ws(' ', p.name, c.scope_mark, CASE WHEN c.second_person THEN 'two' END, p.version, p.state)
       FROM identity.role_permission AS c
       JOIN identity.role AS r ON r.id = c.role_id
       JOIN identity.permission AS p ON p.id = c.permission_id
      WHERE r.code = '${role}' AND r.version = ${String(version)} ORDER BY p.name, p.version`,
  );
const permissionsAtFirst = [
  'account.see 1 in_force aaaaaaa own',
  'claim.close 1 in_force aaaaaaa team',
  'claim.read 1 in_force aaaaaaa firm',
  'claim.work 1 in_force aaaaaaa assigned',
  'console.run 1 in_force aaaaaaa null',
];
const rolesAtFirst = [
  'biller 1 in_force aaaaaaa',
  'client_user 1 in_force aaaaaaa',
  'manager 1 in_force aaaaaaa',
  'support 1 in_force aaaaaaa',
];
/** What stands after some versions were followed by others: each line in the place of its own. */
const followed = (lines: string[], changes: Record<string, string[]>): string[] =>
  lines.flatMap((line) => changes[line.split(' ')[0] ?? ''] ?? [line]);

const refusedWith =
  (...problems: string[]) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof RowsRefused, String(error));
    assert.deepEqual(error.problems, problems);
    return true;
  };

test('permission: the table takes 600 characters and versions, and the names of the product [FR-P2-020, FR-P2-131]', async () => {
  const database = await released();
  // The key is found by its name alone: its group follows the version in force.
  assert.deepEqual(
    linesOf(
      database,
      `SELECT pg_get_constraintdef(oid) FROM pg_constraint
        WHERE conrelid = 'identity.permission_key'::regclass AND contype IN ('p', 'u')`,
    ),
    ['PRIMARY KEY (name)'],
  );
  await connected(server.url(database), async (client) => {
    await inTransaction(client, async () => {
      for (const name of [
        ...['approval.standing_rule.manage', 'approval.small_firm.record'],
        ...['import.work_in_progress.run', 'packet.whole_document.include'],
        ...['playbook.stated_date.record', 'playbook.stated_date.confirm'],
      ]) {
        const text = `INSERT INTO identity.permission_key VALUES ('${name}', 'work')`;
        assert.equal(await attempt(client, text), 1, name);
      }
      const row = (more: object): { text: string; values: unknown[] } => {
        const values = {
          name: 'approval.small_firm.record',
          allows: 'invented',
          permission_group: 'work',
          data_class: 'C3',
          grantable: 'yes',
          agent: false,
          release: first,
          state: 'replaced',
          ...more,
        };
        const places = Object.keys(values).map((_, index) => `$${String(index + 1)}`);
        return {
          text: `INSERT INTO identity.permission (${Object.keys(values).join()}) VALUES (${places.join()})`,
          values: Object.values(values),
        };
      };
      const answers: [object, string | number][] = [
        [{ allows: 'a'.repeat(600) }, 1],
        [{ allows: 'a'.repeat(601), version: 2 }, '23514'],
        // One that says no version is the first, and a release may ship a name again.
        [{}, '23505'],
        [{ version: 2 }, 1],
        [{ version: 0 }, '23514'],
        [{ version: null }, '23502'],
        // A version keeps the group it had; the key is there for its name.
        [{ version: 3, permission_group: 'read' }, 1],
        [{ name: 'nobody.knows', version: 4 }, '23503'],
      ];
      for (const [more, answer] of answers) {
        assert.equal(await attempt(client, row(more)), answer, JSON.stringify(more).slice(0, 60));
      }
    });
  });
});

test('release access: an empty database gets every list, and a second run writes nothing [FR-P2-021, FR-P2-131]', async () => {
  const database = await released();
  const url = asMigration(database);
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), [
    ...lists.permissions.map(({ name }) => ({ kind: 'permission missing', name })),
    ...lists.roles.map(({ code }) => ({ kind: 'role missing', name: code })),
  ]);
  assert.deepEqual(await applied(database, lists, first), {
    permissions: { added: 5, replaced: 0, withdrawn: 0, left: 0 },
    roles: { added: 4, replaced: 0, left: 0 },
  });
  assert.deepEqual(permissionsIn(database), permissionsAtFirst);
  assert.deepEqual(rolesIn(database), rolesAtFirst);
  assert.deepEqual(cellsIn(database, 'biller', 1), [
    'claim.read assigned 1 in_force',
    'claim.work assigned 1 in_force',
  ]);
  assert.deepEqual(cellsIn(database, 'manager', 1), [
    ...['account.see own 1 in_force', 'claim.close team 1 in_force'],
    ...['claim.read firm 1 in_force', 'claim.work assigned two 1 in_force'],
  ]);
  assert.deepEqual(cellsIn(database, 'client_user', 1), ['account.see own 1 in_force']);
  assert.deepEqual(cellsIn(database, 'support', 1), [
    ...['account.see own 1 in_force', 'console.run platform two 1 in_force'],
  ]);
  assert.deepEqual(
    linesOf(
      database,
      `SELECT concat_ws(' ', name, allows, permission_group, data_class, grantable, agent, second_person)
         FROM identity.permission WHERE name IN ('account.see', 'claim.read', 'claim.work') ORDER BY name`,
    ),
    [
      ...['account.see Invented own C3 no t f', 'claim.read Invented read C4 yes f f'],
      'claim.work Invented work C3 yes f t',
    ],
  );
  assert.deepEqual(linesOf(database, 'SELECT * FROM identity.role_key ORDER BY code'), [
    ...['biller|firm', 'client_user|client', 'manager|firm', 'support|operator'],
  ]);
  assert.equal(
    server.sql(database, "SELECT name FROM identity.role WHERE code = 'client_user'"),
    'Client user',
  );
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), []);

  // Again, under another release and in another order: not a row is touched.
  const before = held(database);
  const reversed: AccessRows = {
    permissions: lists.permissions.toReversed(),
    roles: lists.roles.toReversed(),
    cells: lists.cells.toReversed(),
  };
  assert.deepEqual(await applied(database, reversed, second), {
    permissions: { added: 0, replaced: 0, withdrawn: 0, left: 5 },
    roles: { added: 0, replaced: 0, left: 4 },
  });
  assert.deepEqual(held(database), before);
});

test('release access: a permission that changes gets a new version, and so does each role that holds it [FR-P2-131, LD-217]', async () => {
  const database = await released();
  const url = asMigration(database);
  await applied(database, lists, first);
  const old = cellsIn(database, 'biller', 1);
  const changed = withPermission('claim.work', { allows: 'Something else' });
  assert.deepEqual(await rowDifferences(url, withAccess(changed)), [
    { kind: 'permission differs', name: 'claim.work' },
  ]);
  assert.deepEqual(await applied(database, changed, second), {
    permissions: { added: 0, replaced: 1, withdrawn: 0, left: 4 },
    roles: { added: 0, replaced: 2, left: 2 },
  });
  const workTwice = [
    'claim.work 1 replaced aaaaaaa assigned',
    'claim.work 2 in_force bbbbbbb assigned',
  ];
  assert.deepEqual(
    permissionsIn(database),
    followed(permissionsAtFirst, { 'claim.work': workTwice }),
  );
  const rolesTwice = {
    biller: ['biller 1 replaced aaaaaaa', 'biller 2 in_force bbbbbbb'],
    manager: ['manager 1 replaced aaaaaaa', 'manager 2 in_force bbbbbbb'],
  };
  assert.deepEqual(rolesIn(database), followed(rolesAtFirst, rolesTwice));
  // The new versions point at what is in force, and the old ones say what they said.
  assert.deepEqual(cellsIn(database, 'biller', 2), [
    'claim.read assigned 1 in_force',
    'claim.work assigned 2 in_force',
  ]);
  assert.deepEqual(cellsIn(database, 'manager', 2), [
    ...['account.see own 1 in_force', 'claim.close team 1 in_force'],
    ...['claim.read firm 1 in_force', 'claim.work assigned two 2 in_force'],
  ]);
  assert.deepEqual(
    cellsIn(database, 'biller', 1),
    old.map((line) =>
      line.replace('claim.work assigned 1 in_force', 'claim.work assigned 1 replaced'),
    ),
  );
  assert.deepEqual(await rowDifferences(url, withAccess(changed)), []);

  // The older release run again, under its own name: its lists come back as new versions.
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), [
    { kind: 'permission differs', name: 'claim.work' },
  ]);
  assert.deepEqual(await applied(database, lists, first), {
    permissions: { added: 0, replaced: 1, withdrawn: 0, left: 4 },
    roles: { added: 0, replaced: 2, left: 2 },
  });
  assert.deepEqual(
    permissionsIn(database).filter((line) => line.startsWith('claim.work')),
    [
      'claim.work 1 replaced aaaaaaa assigned',
      'claim.work 2 replaced bbbbbbb assigned',
      'claim.work 3 in_force aaaaaaa assigned',
    ],
  );
  assert.deepEqual(rolesIn(database).slice(0, 3), [
    ...['biller 1 replaced aaaaaaa', 'biller 2 replaced bbbbbbb', 'biller 3 in_force aaaaaaa'],
  ]);
  assert.deepEqual(cellsIn(database, 'biller', 3), [
    'claim.read assigned 1 in_force',
    'claim.work assigned 3 in_force',
  ]);
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), []);
});

test('release access: a change of any field of a permission or a name of a role is a new version [FR-P2-131]', async () => {
  const database = await released();
  const url = asMigration(database);
  const changes: Partial<PermissionRow>[] = [
    { group: 'approval' },
    { dataClass: 'C4' },
    { grantable: 'role_only' },
    { agent: true },
    { secondPerson: true },
    { allows: 'invented' },
  ];
  for (const change of changes) {
    const what = JSON.stringify(change);
    await applied(database, lists, first);
    const wanted = withPermission('claim.close', change);
    assert.deepEqual(
      (await rowDifferences(url, withAccess(wanted))).map(({ kind, name }) => `${kind}: ${name}`),
      [
        'permission differs: claim.close',
        ...(change.group === undefined ? [] : ['permission key differs: claim.close']),
      ],
      what,
    );
    // One role holds it.
    assert.deepEqual(
      await applied(database, wanted, second),
      {
        permissions: { added: 0, replaced: 1, withdrawn: 0, left: 4 },
        roles: { added: 0, replaced: 1, left: 3 },
      },
      what,
    );
    assert.deepEqual(await rowDifferences(url, withAccess(wanted)), [], what);
  }
  // Each version keeps the group it had, and the key has the one in force.
  assert.deepEqual(
    linesOf(
      database,
      `SELECT DISTINCT permission_group FROM identity.permission WHERE name = 'claim.close' ORDER BY 1`,
    ),
    ['approval', 'work'],
  );
  assert.equal(
    server.sql(
      database,
      `SELECT permission_group FROM identity.permission_key WHERE name = 'claim.close'`,
    ),
    'work',
  );

  await applied(database, lists, first);
  const renamed: AccessRows = {
    ...lists,
    roles: lists.roles.map((role) => (role.code === 'support' ? { ...role, name: 'Help' } : role)),
  };
  assert.deepEqual(await rowDifferences(url, withAccess(renamed)), [
    { kind: 'role differs', name: 'support' },
  ]);
  assert.deepEqual((await applied(database, renamed, second))?.roles, {
    ...{ added: 0, replaced: 1, left: 3 },
  });
  assert.deepEqual(await rowDifferences(url, withAccess(renamed)), []);
});

test('release access: a cell that goes, changes or comes gives that role alone a new version [FR-P2-021, FR-P2-131]', async () => {
  const added = [...cellLines, 'biller claim.close assigned'];
  const without = cellLines.filter((line) => line !== 'manager claim.work assigned two');
  const other = (from: string, to: string): string[] =>
    cellLines.map((line) => (line === from ? to : line));
  const cases: [string, string[], string, { kind: string; name: string }][] = [
    ['gone', without, 'manager', { kind: 'role cell not in the list', name: 'manager claim.work' }],
    [
      'another mark',
      other('biller claim.read assigned', 'biller claim.read own'),
      'biller',
      { kind: 'role cell differs', name: 'biller claim.read' },
    ],
    [
      'no second person',
      other('support console.run platform two', 'support console.run platform'),
      'support',
      { kind: 'role cell differs', name: 'support console.run' },
    ],
    [
      'one more',
      [...cellLines, 'biller claim.close own'],
      'biller',
      { kind: 'role cell missing', name: 'biller claim.close' },
    ],
  ];
  const database = await released();
  const url = asMigration(database);
  for (const [what, lines, role, difference] of cases) {
    await applied(database, lists, first);
    const versions = (): string[] =>
      linesOf(
        database,
        `SELECT code || ' ' || id FROM identity.role WHERE state = 'in_force' ORDER BY code`,
      );
    const before = versions();
    const wanted = withCells(...lines);
    assert.deepEqual(await rowDifferences(url, withAccess(wanted)), [difference], what);
    assert.deepEqual(
      await applied(database, wanted, second),
      {
        permissions: { added: 0, replaced: 0, withdrawn: 0, left: 5 },
        roles: { added: 0, replaced: 1, left: 3 },
      },
      what,
    );
    const others = (all: string[]): string[] => all.filter((line) => !line.startsWith(`${role} `));
    assert.deepEqual(others(versions()), others(before), what);
    assert.notDeepEqual(versions(), before, what);
    assert.deepEqual(await rowDifferences(url, withAccess(wanted)), [], what);
  }

  // A cell that widens how far any role of a firm reaches changes the permission too, which
  // says so of itself: then every role that holds it has a new version.
  await applied(database, lists, first);
  assert.deepEqual(await rowDifferences(url, withAccess(withCells(...added))), [
    { kind: 'permission differs', name: 'claim.close' },
    { kind: 'role cell missing', name: 'biller claim.close' },
  ]);
  assert.deepEqual(await applied(database, withCells(...added), second), {
    permissions: { added: 0, replaced: 1, withdrawn: 0, left: 4 },
    roles: { added: 0, replaced: 2, left: 2 },
  });
  assert.match(permissionsIn(database).join('\n'), /^claim\.close 2 in_force bbbbbbb assigned$/m);
});

test('release access: how far a permission reaches is the widest mark of a role of a firm [FR-P2-022, LD-217]', async () => {
  const database = await released();
  const widest = async (...lines: string[]): Promise<string> => {
    await applied(database, withCells(...lines), first);
    return server.sql(
      database,
      `SELECT coalesce(widest_scope, 'null') FROM identity.permission
        WHERE name = 'claim.close' AND state = 'in_force'`,
    );
  };
  assert.equal(await widest('biller claim.close own', 'manager claim.close team'), 'team');
  assert.equal(await widest('biller claim.close assigned', 'manager claim.close team'), 'assigned');
  assert.equal(await widest('biller claim.close assigned_listed_kinds'), 'assigned');
  assert.equal(await widest('biller claim.close firm', 'manager claim.close own'), 'firm');
  // No role of a firm holds it, or only while an emergency lasts.
  assert.equal(await widest(), 'null');
  assert.equal(await widest('client_user claim.close assigned'), 'null');
  assert.equal(await widest('biller claim.close emergency_grant'), 'null');
});

test('release access: a permission off the list is withdrawn, and its roles go on without it [FR-P2-131, LD-217]', async () => {
  const database = await released();
  const url = asMigration(database);
  await applyRows(url, withAccess(lists, operation('claim.shut', 'claim.close')), first);
  const without: AccessRows = {
    ...lists,
    permissions: lists.permissions.filter(({ name }) => name !== 'claim.close'),
    cells: lists.cells.filter(({ permission: name }) => name !== 'claim.close'),
  };
  // An operation still asks for it: it could never be allowed.
  const before = held(database);
  const operations = [
    operation('claim.shut', 'claim.read', 'claim.close'),
    operation('claim.look', 'claim.read', 'claim.peek'),
  ];
  await assert.rejects(
    applyRows(url, withAccess(without, ...operations), second),
    refusedWith(
      'operation claim.look: it asks for claim.peek, which is no permission of the list',
      'operation claim.shut: it asks for claim.close, which is no permission of the list',
    ),
  );
  assert.deepEqual(held(database), before);
  assert.deepEqual(await rowDifferences(url, withAccess(without, ...operations)), [
    { kind: 'operation differs', name: 'claim.shut' },
    { kind: 'operation missing', name: 'claim.look' },
    { kind: 'operation names no permission', name: 'claim.look claim.peek' },
    { kind: 'operation names no permission', name: 'claim.shut claim.close' },
    { kind: 'permission not in the list', name: 'claim.close' },
    { kind: 'role cell not in the list', name: 'manager claim.close' },
  ]);

  assert.deepEqual(await applied(database, without, second), {
    permissions: { added: 0, replaced: 0, withdrawn: 1, left: 4 },
    roles: { added: 0, replaced: 1, left: 3 },
  });
  assert.deepEqual(
    permissionsIn(database),
    followed(permissionsAtFirst, { 'claim.close': ['claim.close 1 withdrawn aaaaaaa team'] }),
  );
  assert.deepEqual(cellsIn(database, 'manager', 2), [
    ...['account.see own 1 in_force', 'claim.read firm 1 in_force'],
    'claim.work assigned two 1 in_force',
  ]);
  assert.deepEqual(await rowDifferences(url, withAccess(without)), []);
  // It comes back as a version of its own.
  assert.deepEqual(await applied(database, lists, third), {
    permissions: { added: 1, replaced: 0, withdrawn: 0, left: 4 },
    roles: { added: 0, replaced: 1, left: 3 },
  });
  assert.match(permissionsIn(database).join('\n'), /^claim\.close 2 in_force ccccccc team$/m);
});

test('release access: a role never goes and never changes its side [FR-P2-021, FR-P2-089]', async () => {
  const database = await released();
  const url = asMigration(database);
  await applied(database, lists, first);
  const before = held(database);
  const without: AccessRows = {
    ...lists,
    roles: lists.roles.filter(({ code }) => code !== 'biller'),
    cells: lists.cells.filter(({ role }) => role !== 'biller'),
  };
  await assert.rejects(
    applied(database, without, second),
    refusedWith('role biller: it is not on the list any more: grants name it, so leave it there'),
  );
  assert.deepEqual(await rowDifferences(url, withAccess(without)), [
    { kind: 'role not in the list', name: 'biller' },
  ]);
  const turned: AccessRows = {
    ...lists,
    roles: lists.roles.map((role) => (role.code === 'biller' ? { ...role, side: 'client' } : role)),
  };
  await assert.rejects(
    applied(database, turned, second),
    refusedWith(
      'role biller: it is of another side than before: give what is new a code of its own',
    ),
  );
  assert.deepEqual(await rowDifferences(url, withAccess(turned)), [
    { kind: 'role differs', name: 'biller' },
  ]);
  assert.deepEqual(held(database), before);
});

test('release access: the check names what a hand changed, and the step puts it right [SR-P2-052]', async () => {
  const ofRole = (code: string): string => `(SELECT id FROM identity.role WHERE code = '${code}')`;
  const ofPermission = (name: string): string =>
    `(SELECT id FROM identity.permission WHERE name = '${name}' AND state = 'in_force')`;
  /** The permission of a role, turned to one that is replaced. */
  const older = `INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, agent, release, state, version)
     VALUES ('claim.read', 'old', 'read', 'C3', 'yes', false, 'by hand', 'replaced', 7)`;
  const cases: [string, string, string[]][] = [
    [
      'a cell is gone',
      `DELETE FROM identity.role_permission
        WHERE role_id = ${ofRole('biller')} AND permission_id = ${ofPermission('claim.read')}`,
      ['role cell missing: biller claim.read'],
    ],
    [
      'a cell is wider',
      `UPDATE identity.role_permission SET scope_mark = 'firm'
        WHERE role_id = ${ofRole('biller')} AND permission_id = ${ofPermission('claim.read')}`,
      ['role cell differs: biller claim.read'],
    ],
    [
      'a cell is there that no list has',
      `INSERT INTO identity.role_permission
       VALUES (${ofRole('biller')}, ${ofPermission('console.run')}, 'firm', false)`,
      ['role cell not in the list: biller console.run'],
    ],
    [
      'a permission is withdrawn',
      `UPDATE identity.permission SET state = 'withdrawn' WHERE name = 'claim.read'`,
      [
        'permission missing: claim.read',
        'role cell not in force: biller claim.read',
        'role cell not in force: manager claim.read',
      ],
    ],
    [
      'a role points at a permission that is replaced',
      `${older};
       UPDATE identity.role_permission
          SET permission_id = (SELECT id FROM identity.permission WHERE version = 7)
        WHERE role_id = ${ofRole('biller')} AND permission_id = ${ofPermission('claim.read')}`,
      ['role cell not in force: biller claim.read'],
    ],
    [
      'a role points at both versions of one permission',
      `${older};
       INSERT INTO identity.role_permission
       SELECT ${ofRole('biller')}, id, 'firm', false FROM identity.permission WHERE version = 7`,
      ['role cell not in force: biller claim.read'],
    ],
    [
      'a role is in force no more',
      `UPDATE identity.role SET state = 'withdrawn' WHERE code = 'support'`,
      ['role missing: support'],
    ],
    [
      'a permission says another width',
      `UPDATE identity.permission SET widest_scope = 'firm' WHERE name = 'claim.work'`,
      ['permission differs: claim.work'],
    ],
    [
      'a key has another group',
      `UPDATE identity.permission_key SET permission_group = 'read' WHERE name = 'claim.work'`,
      ['permission key differs: claim.work'],
    ],
    [
      'a permission is there that no list has',
      `INSERT INTO identity.permission_key VALUES ('hand.made', 'read');
       INSERT INTO identity.permission
         (name, allows, permission_group, data_class, grantable, agent, release, state)
       VALUES ('hand.made', 'by hand', 'read', 'C3', 'yes', false, 'by hand', 'in_force')`,
      ['permission not in the list: hand.made'],
    ],
  ];
  for (const [what, sql, differences] of cases) {
    const database = await released();
    const url = asMigration(database);
    await applied(database, lists, first);
    server.sql(database, sql);
    const before = held(database);
    const found = await rowDifferences(url, withAccess(lists));
    assert.deepEqual(
      found.map(({ kind, name }) => `${kind}: ${name}`),
      differences,
      what,
    );
    assert.deepEqual(held(database), before, what);
    // Under the very name of the release that is there.
    await applied(database, lists, first);
    assert.deepEqual(await rowDifferences(url, withAccess(lists)), [], what);
  }
});

test('release access: a role that no list has stops the step, and a bare key of a permission is left and named [FR-P2-021, SR-P2-052]', async () => {
  const database = await released();
  const url = asMigration(database);
  await applied(database, lists, first);
  server.sql(
    database,
    `INSERT INTO identity.permission_key VALUES ('hand.made', 'read');
     INSERT INTO identity.role_key VALUES ('helper', 'firm')`,
  );
  const bare = { kind: 'permission key not in the list', name: 'hand.made' };
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), [
    bare,
    { kind: 'role not in the list', name: 'helper' },
  ]);
  const before = held(database);
  await assert.rejects(
    applied(database, withPermission('claim.work', { allows: 'Something else' }), second),
    refusedWith('role helper: it is not on the list any more: grants name it, so leave it there'),
  );
  assert.deepEqual(held(database), before);
  // Without the role the step goes through, and takes nothing away that it did not bring.
  server.sql(database, "DELETE FROM identity.role_key WHERE code = 'helper'");
  assert.deepEqual((await applied(database, lists, second))?.permissions, {
    ...{ added: 0, replaced: 0, withdrawn: 0, left: 5 },
  });
  assert.deepEqual(await rowDifferences(url, withAccess(lists)), [bare]);
});

test('release access: lists of a wrong form are told before anything is sent [FR-P2-020, FR-P2-021]', async () => {
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  const words = 'Kept Out';
  const told = async (access: unknown, message: string): Promise<void> => {
    const given = { ...withAccess(), access } as ReleaseRows;
    await assert.rejects(applyRows(nowhere, given, first), { name: 'TypeError', message }, message);
    await assert.rejects(rowDifferences(nowhere, given), { message }, message);
  };
  await told(null, 'there are no lists of permissions and roles');
  await told({ ...lists, permissions: undefined }, 'there is no list of permissions');
  await told({ ...lists, roles: words }, 'there is no list of roles');
  await told({ ...lists, cells: undefined }, 'there is no list of cells');
  const [one] = lists.permissions;
  assert.ok(one);
  const permissions = (...rows: unknown[]): object => ({ permissions: rows, roles: [], cells: [] });
  await told(permissions(one, one), 'the list names a permission twice');
  const wrongPermissions: [keyof PermissionRow, unknown[], string][] = [
    [
      'name',
      [words, 'claim', 'claim.re-read', 'claim._read', 'claim.read2', `a.${'b'.repeat(79)}`, 7],
      'its name is not of small letters and underscores in parts, at most 80',
    ],
    ['group', [words, null], 'its group is not on the list'],
    ['dataClass', ['', 'C3, C4, C5 ', null], 'its dataClass is not of 1 to 10 characters'],
    ['grantable', [words, null], 'its grantable is not yes, role_only or no'],
    ['agent', ['true', undefined], 'its agent is not a yes or no'],
    ['secondPerson', ['true', null, undefined], 'its secondPerson is not a yes or no'],
    ['allows', ['', 'a'.repeat(601), null], 'its allows is not of 1 to 600 characters'],
  ];
  assert.deepEqual(wrongPermissions.map(([field]) => field).sort(), Object.keys(one).sort());
  for (const [field, values, message] of wrongPermissions) {
    for (const value of values) {
      await told(permissions(one, { ...one, [field]: value }), `permission 2: ${message}`);
    }
  }

  const [biller] = lists.roles;
  assert.ok(biller);
  const roles = (...rows: unknown[]): object => ({ ...lists, roles: rows, cells: [] });
  await told(roles(biller, biller), 'the list names a role twice');
  const wrongRoles: [string, unknown[], string][] = [
    [
      'code',
      [words, 'a'.repeat(41), 'biller2', null],
      'its code is not of small letters and underscores, at most 40',
    ],
    ['side', [words, null], 'its side is not firm, client or operator'],
    ['name', ['', 'a'.repeat(81), null], 'its name is not of 1 to 80 characters'],
  ];
  for (const [field, values, message] of wrongRoles) {
    for (const value of values) {
      await told(roles({ ...biller, [field]: value }), `role 1: ${message}`);
    }
  }

  const given = (...lines: string[]): AccessRows => withCells(...lines);
  await told(
    given('biller claim.read own', 'biller claim.read firm'),
    'the list names a cell twice',
  );
  await told(given('helper claim.read own'), 'cell 1: its role is not on the list');
  await told(given('biller claim.peek own'), 'cell 1: its permission is not on the list');
  const [cell] = lists.cells;
  await told(
    { ...lists, cells: [{ ...cell, secondPerson: 'no' }] },
    'cell 1: its secondPerson is not a yes or no',
  );
  const marks = {
    biller: ['own', 'team', 'assigned', 'assigned_listed_kinds', 'firm', 'emergency_grant'],
    client_user: ['own', 'assigned', 'manager_preset'],
    support: ['own', 'platform', 'support_grant'],
  };
  const all = [...new Set(Object.values(marks).flat()), 'all', ''];
  for (const [role, taken] of Object.entries(marks)) {
    for (const mark of all) {
      const lines = given(`${role} claim.read ${mark}`);
      if (taken.includes(mark)) {
        await assert.rejects(rowDifferences(nowhere, withAccess(lines)), /could not be reached/);
      } else {
        await told(lines, 'cell 1: its mark is none that a role of its side holds');
      }
    }
  }
});

test('release access: a run that brings no lists leaves the five tables alone [LD-217]', async () => {
  const database = await released();
  const url = asMigration(database);
  // It asks for a code that is no permission: without the lists nobody can say so.
  const rows = withAccess(undefined, operation('sample.look', 'sample.note.read'));
  assert.equal('access' in (await applyRows(url, rows, first)), false);
  assert.deepEqual(held(database), ['', '', '', '', '']);
  await applied(database, lists, first);
  const before = held(database);
  await applyRows(url, rows, second);
  assert.deepEqual(held(database), before);
  assert.deepEqual(await rowDifferences(url, rows), []);
});

test('release access: the step is whole or not at all, and two at once make one version [NFR-OPS]', async () => {
  const database = await released();
  const url = asMigration(database);
  await applied(database, lists, first);
  const before = held(database);
  // It adds, replaces and withdraws permissions, and changes roles.
  const next: AccessRows = {
    ...lists,
    permissions: [
      ...lists.permissions.filter(({ name }) => name !== 'claim.close'),
      permission('claim.open'),
    ].map((row) => (row.name === 'claim.read' ? { ...row, group: 'work' } : row)),
    cells: cells(
      ...cellLines.filter((line) => !line.includes('claim.close')),
      'manager claim.open team',
    ),
  };
  server.sql(
    database,
    `CREATE FUNCTION public.fails() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'ZZ001'; END $$`,
  );
  const stages = [
    'INSERT ON identity.permission_key',
    'UPDATE ON identity.permission_key',
    'UPDATE ON identity.permission',
    'INSERT ON identity.permission',
    'UPDATE ON identity.role',
    'INSERT ON identity.role',
    'INSERT ON identity.role_permission',
    'INSERT ON platform.operation',
  ];
  const rows = withAccess(next, operation('claim.look', 'claim.read'));
  for (const stage of stages) {
    const table = stage.split(' ').at(-1) ?? '';
    server.sql(
      database,
      `CREATE TRIGGER stage AFTER ${stage} FOR EACH ROW EXECUTE FUNCTION public.fails()`,
    );
    await assert.rejects(applyRows(url, rows, second), { code: 'ZZ001' }, stage);
    server.sql(database, `DROP TRIGGER stage ON ${table}`);
    assert.deepEqual(held(database), before, stage);
  }

  const both = await Promise.all([applyRows(url, rows, second), applyRows(url, rows, second)]);
  assert.deepEqual(both.map(({ access }) => access?.permissions.replaced).sort(), [0, 1]);
  assert.equal(
    server.sql(database, `SELECT max(version) FROM identity.permission`),
    '2',
    'each has one version more, and not two',
  );
  assert.equal(server.sql(database, `SELECT max(version) FROM identity.role`), '2');

  for (const login of ['rcm_application', 'rcm_emergency']) {
    await assert.rejects(
      applyRows(server.url(database, login), withAccess(lists), third),
      NotTheMigrationLogin,
    );
  }
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firm, practice, person] = [uuid('0a'), uuid('a1'), uuid('c1')];
/** 32 bytes that a sign-in or a take would have given, invented from a name. */
const tokenOf = (name: string): Buffer =>
  createHash('sha256').update(`an invented token of ${name}`).digest();
const hashOf = (token: Buffer | string): string => createHash('sha256').update(token).digest('hex');

test('release access: who holds a role holds the same after its permissions changed, and nothing withdrawn [FR-P2-021, ADR-004]', async () => {
  const database = await released();
  // Each release brings the kind of the step that waits: none may take it away.
  const stepKinds = [
    {
      ...{ code: 'sample.kind', of: 'firm', class: 'normal', runtime: 'none', role: 'job_normal' },
      ...{ maxCrashes: 5, maxFailures: 3, purposeFrom: 'job' },
      ...{ ownerTable: 'sample.page', ownerKey: 'page_key' },
    },
  ];
  const release = async (access: AccessRows, name: string): Promise<void> => {
    await applyRows(asMigration(database), { ...withAccess(access), stepKinds }, name);
  };
  await release(lists, first);
  const session = tokenOf('session').toString('base64url');
  const lease = tokenOf('lease');
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state) VALUES ('${practice}', '${firm}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state)
     VALUES ('${person}', '${firm}', 'firm_user', 'active');
     INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     VALUES ('${firm}', '${person}', 'firm_user', 'manager', 'firm', 'in_force');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firm}', '${person}', false, '${practice}', 'in_force');
     INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firm}', '${person}', decode('${hashOf(session)}', 'hex'), now(), now(), now(), 'active');
     INSERT INTO identity.job
       (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${uuid('e1')}', '${firm}', '${person}', 'sample.run_notes', false, 1, true, 'queued');
     INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
     VALUES ('${firm}', '${uuid('e1')}', '${practice}');
     INSERT INTO queue.step
       (id, firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
        priority, due_at, crashes, failures, max_crashes, max_failures, state, lease_until, lease_hash)
     VALUES ('${uuid('f1')}', '${firm}', '${uuid('e1')}', 'normal', 'none', 'sample.kind', 'sample',
             '${uuid('51')}', decode('${hashOf('step')}', 'hex'), 5, now(), 1, 0, 5, 3, 'ready',
             now() + interval '1 hour', decode('${hashOf(lease)}', 'hex'))`,
  );
  /** What an opener answers, as `permission mark`. */
  const opened = (login: string, text: string, values: unknown[]): Promise<string[]> =>
    connected(server.url(database, login), (client) =>
      inTransaction(client, async () => {
        const { rows } = await client.query<{ permissions: string[]; marks: string[] }>(
          text,
          values,
        );
        const [row] = rows;
        assert.ok(row);
        return row.permissions.map((name, index) => `${name} ${row.marks[index] ?? ''}`);
      }),
    );
  /** The scope of the person, and that of a job of the person: always the same. */
  const holds = async (): Promise<string[]> => {
    const staff = await opened('rcm_application', 'SELECT * FROM platform.scope_begin($1)', [
      session,
    ]);
    const job = await opened('rcm_job_normal', 'SELECT * FROM platform.scope_begin_step($1, $2)', [
      uuid('f1'),
      lease,
    ]);
    assert.deepEqual(job, staff);
    return staff;
  };
  const all = [
    ...['account.see own', 'claim.close team', 'claim.read firm', 'claim.work assigned'],
  ];
  assert.deepEqual(await holds(), all);
  await release(withPermission('claim.read', { allows: 'Something else' }), second);
  assert.deepEqual(await holds(), all);
  await release(withPermission('claim.work', { group: 'approval' }), third);
  assert.deepEqual(await holds(), all);

  await release(
    {
      ...lists,
      permissions: lists.permissions.filter(({ name }) => name !== 'claim.read'),
      cells: lists.cells.filter(({ permission: name }) => name !== 'claim.read'),
    },
    third,
  );
  assert.deepEqual(await holds(), [
    ...['account.see own', 'claim.close team', 'claim.work assigned'],
  ]);
  // The older release run again gives it back.
  await release(lists, first);
  assert.deepEqual(await holds(), all);
});
