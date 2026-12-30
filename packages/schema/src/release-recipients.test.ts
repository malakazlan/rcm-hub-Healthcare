import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import {
  applyRows,
  rowDifferences,
  WrongList,
  type RecipientRow,
  type ReleaseRows,
} from './release-rows.ts';
import { shippedActions } from './test-support/samples.ts';

const server = startServer();
after(() => {
  server.stop();
});

const bootstrap = readFileSync(resolve(import.meta.dirname, '../bootstrap.sql'), 'utf8');
/** A database after `roles` and `migrate`, and its address for the step of a release. */
async function released(): Promise<{ database: string; url: string }> {
  const database = server.createDatabase();
  server.sql(database, bootstrap);
  const url = server.url(database, 'rcm_migration');
  await migrate({ url, folder: migrationsFolder });
  return { database, url };
}
const [first, second, third] = ['aaaaaaa', 'bbbbbbb', 'ccccccc'];

/** `kind rule recipient`, one line for each. */
const told = (...lines: string[]): RecipientRow[] =>
  lines.map((line) => {
    const [kind = '', rule, recipient = ''] = line.split(' ');
    return { kind, rule: Number(rule), recipient, chain: null, only: null };
  });
const withRecipients = (recipients?: RecipientRow[]): ReleaseRows => ({
  ...{ operations: [], actions: shippedActions, stepKinds: [] },
  ...(recipients === undefined ? {} : { recipients }),
});
const lines = ['NT-02 1 user', 'NT-09 1 user', 'NT-09 1 other_firm_administrators'];

/** Every row, with the transaction that wrote it where that is asked for. */
const rowsIn = (database: string, more = ''): string[] =>
  server
    .sql(
      database,
      `SELECT concat_ws(' ', kind_code, rule_no, recipient, state, release ${more})
         FROM notice.kind_recipient ORDER BY kind_code, rule_no, recipient, id`,
    )
    .split('\n')
    .filter(Boolean);

test('release recipients: the ready kinds and nobody else are told of, and a second run writes nothing [FR-P5-001, LD-224]', async () => {
  const { database, url } = await released();
  assert.deepEqual(
    await rowDifferences(url, withRecipients(told(...lines))),
    [...lines].sort().map((name) => ({ kind: 'notice recipient missing', name })),
  );
  const { recipients } = await applyRows(url, withRecipients(told(...lines)), first);
  assert.deepEqual(recipients, { added: 3, withdrawn: 0, left: 0 });
  assert.deepEqual(rowsIn(database), [
    'NT-02 1 user in_force aaaaaaa',
    'NT-09 1 other_firm_administrators in_force aaaaaaa',
    'NT-09 1 user in_force aaaaaaa',
  ]);
  assert.deepEqual(await rowDifferences(url, withRecipients(told(...lines))), []);

  const before = rowsIn(database, ', xmin, id');
  const again = await applyRows(url, withRecipients(told(...lines.toReversed())), second);
  assert.deepEqual(again.recipients, { added: 0, withdrawn: 0, left: 3 });
  // And a run that brings no such list leaves the table alone.
  assert.equal((await applyRows(url, withRecipients(), second)).recipients, undefined);
  assert.deepEqual(await rowDifferences(url, withRecipients()), []);
  assert.deepEqual(rowsIn(database, ', xmin, id'), before);
});

test('release recipients: a rule that goes is withdrawn and never removed, and one that comes back is a new row [FR-P5-001, LD-224]', async () => {
  const { database, url } = await released();
  await applyRows(url, withRecipients(told(...lines)), first);
  const fewer = withRecipients(told('NT-02 1 user', 'NT-09 1 user', 'NT-04 2 user'));
  assert.deepEqual(await rowDifferences(url, fewer), [
    { kind: 'notice recipient missing', name: 'NT-04 2 user' },
    { kind: 'notice recipient not in the list', name: 'NT-09 1 other_firm_administrators' },
  ]);
  const { recipients } = await applyRows(url, fewer, second);
  assert.deepEqual(recipients, { added: 1, withdrawn: 1, left: 2 });
  assert.deepEqual(await rowDifferences(url, fewer), []);
  // The release of before, run again, puts its own list back.
  await applyRows(url, withRecipients(told(...lines)), third);
  assert.deepEqual(rowsIn(database), [
    'NT-02 1 user in_force aaaaaaa',
    'NT-04 2 user withdrawn bbbbbbb',
    'NT-09 1 other_firm_administrators withdrawn aaaaaaa',
    'NT-09 1 other_firm_administrators in_force ccccccc',
    'NT-09 1 user in_force aaaaaaa',
  ]);
});

test('release recipients: what the database cannot work out is refused by its name, before anything is sent [FR-P5-001, LD-224]', async () => {
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  const [good] = told('NT-14 1 firm_administrators');
  assert.ok(good);
  for (const [row, said] of [
    [{ recipient: 'lead' }, 'NT-14 tells lead, whom the database cannot work out yet'],
    [{ recipient: 'uploader' }, 'NT-14 tells uploader, whom the database cannot work out yet'],
    [{ chain: 'CH-4' }, 'NT-14 has a chain, which nothing runs yet'],
    [
      { only: 'overdue' },
      'NT-14 tells firm_administrators in one case alone, which the database cannot tell yet',
    ],
    [{ kind: 'nt-14' }, 'its kind is not a code such as NT-01'],
    [{ kind: 'NT-1' }, 'its kind is not a code such as NT-01'],
    [{ rule: 0 }, 'its rule is not a whole number from 1 to 20'],
    [{ rule: 21 }, 'its rule is not a whole number from 1 to 20'],
    [{ rule: 1.5 }, 'its rule is not a whole number from 1 to 20'],
    [{ recipient: 'Mr Invented' }, 'its recipient is not a code'],
  ] as const) {
    const rows = withRecipients([good, { ...good, rule: 2, ...row }]);
    const refusal = (error: unknown): boolean => {
      assert.ok(error instanceof WrongList);
      assert.equal(error.message, `notice recipient 2: ${said}`);
      return true;
    };
    await assert.rejects(applyRows(nowhere, rows, first), refusal);
    await assert.rejects(rowDifferences(nowhere, rows), refusal);
  }
  await assert.rejects(applyRows(nowhere, withRecipients([good, good]), first), {
    message: 'the list names a notice recipient twice',
  });
  await assert.rejects(
    applyRows(nowhere, { ...withRecipients(), recipients: 'all' as never }, first),
    { message: 'there is no list of notice recipients' },
  );
});

test('release recipients: a step that fails afterwards leaves the table as it was [NFR-OPS]', async () => {
  const { database, url } = await released();
  await applyRows(url, withRecipients(told(...lines)), first);
  const before = rowsIn(database, ', xmin, id');
  server.sql(
    database,
    `CREATE FUNCTION public.fails() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'ZZ001'; END $$;
     CREATE TRIGGER fails AFTER INSERT ON platform.operation FOR EACH ROW EXECUTE FUNCTION public.fails()`,
  );
  const operation = { name: 'sample.look', permissions: [], agentToolKind: null };
  const next = { ...withRecipients(told('NT-04 1 user')), operations: [operation] };
  await assert.rejects(applyRows(url, next, second), { code: 'ZZ001' });
  assert.deepEqual(rowsIn(database, ', xmin, id'), before);
});
