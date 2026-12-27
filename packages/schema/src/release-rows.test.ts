import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';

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

const notPermitted = '42501';
const notAllowed = '23514';
const empty = '23502';

const part = (letter: string, length = 32): string => letter.repeat(length);
/** As long as a name may be, in as many parts as it may have. */
const longest = [part('a'), part('b'), 'c', part('d', 12)].join('.');

test('operation: the table takes a right row and no other [ADR-006]', async () => {
  const database = await released();
  assert.equal(longest.length, 80);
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
  // actions holds the one that a migration shipped; events refer to it, so nobody at all
  // empties it.
  assert.deepEqual(await answers('rcm_migration', 'rcm_owner_tables'), [
    1,
    1,
    1,
    0,
    1,
    2,
    2,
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
