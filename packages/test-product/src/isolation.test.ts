import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDatabase, type Principal, type Transaction } from '@rcm/data';
import { logins, render, tables, type Table } from '@rcm/schema';
import { startServer, type Pooler } from '@rcm/test-db';
import { cast, type Caller } from './cast.ts';
import { productDatabase, productPooler } from './index.ts';
import { isOwn, isolation, probes, type Line, type Setting } from './isolation.ts';
import { dayOfRows, seedRows, type Place, type Seeded } from './rows.ts';
import { samples } from './samples.ts';
import { shapeSamples, shapeSql, shapeTables } from './test-support/shapes.ts';

const server = startServer();
after(() => {
  server.stop();
});

/** Two firms; the first has two practices. Each place has a bystander account of its own. */
const places: [Place, Place, Place] = [
  { firm: 'A', practice: 'A1', account: 'a' },
  { firm: 'A', practice: 'A2', account: 'b' },
  { firm: 'B', practice: 'B1', account: 'c' },
];
const all: Table[] = [...tables, ...shapeTables];

let database: string;
let pooler: Pooler;
let seeded: Seeded;
let callers: Caller[];
const lines: Line[] = [];
const setting = (over: Partial<Setting> = {}): Setting => ({
  server,
  database,
  pooler,
  tables: all,
  logins,
  seeded,
  places,
  callers,
  ...over,
});

before(async () => {
  database = await productDatabase(server, dayOfRows);
  server.sql(database, shapeSql);
  seeded = seedRows(server, database, all, places, { ...samples, ...shapeSamples });
  // An outcome is the only one of its key: the one of the first place is taken away, so
  // that its account can add it and another account can try to.
  server.sql(
    database,
    `DELETE FROM platform.request_key_outcome WHERE account_id = '${seeded.account(places[0].account)}'`,
  );
  const people = cast(seeded, all, places, places);
  server.sql(database, people.sql);
  ({ callers } = people);
  // One server connection for the application: every caller follows another on it.
  pooler = await productPooler(server, (login) =>
    login.name === 'rcm_application' ? { ...login, connections: 1 } : login,
  );
});

const printed = (line: Line): string =>
  `${line.table}: ${String(line.rows)} rows, ${String(line.callers)} callers, ${probes
    .map((probe) => `${probe} ${String(line.probes[probe].ran)}`)
    .join(
      ' ',
    )}, ${String(probes.reduce((sum, probe) => sum + line.probes[probe].notApplicable, 0))} not applicable, ${String(Math.round(line.milliseconds))} ms`;

test('isolation: every declared table, as every caller [SR-P2-025]', async (t) => {
  const start = performance.now();
  const findings = await isolation(setting({ report: (line) => void lines.push(line) }));
  const seconds = (performance.now() - start) / 1000;
  for (const line of lines) t.diagnostic(printed(line));
  t.diagnostic(`${String(lines.length)} tables in ${seconds.toFixed(1)} s`);
  assert.deepEqual(findings, []);
  assert.deepEqual(lines.map(({ table }) => table).sort(), all.map(({ name }) => name).sort());
  // Above this the growth is a decision, not a surprise.
  assert.ok(seconds < 90, `the suite took ${seconds.toFixed(1)} s`);
});

test('isolation: without a scope every login reads nothing and writes nothing [SR-P2-007]', async () => {
  // The first test ran the probe; here it is counted, and shown from its other side.
  // Five tries for each table and login, each one run or counted as one that cannot be.
  const count = (which: 'ran' | 'notApplicable'): number =>
    lines.reduce((sum, line) => sum + line.probes.P9[which], 0);
  assert.equal(count('ran') + count('notApplicable'), all.length * logins.length * 5);
  // Not run: the read of a list by a login that may read it (six lists of roles and
  // permissions, three of the audit trail, and the operations by the two logins for people),
  // and the insert of the migration login into its own record.
  assert.equal(count('notApplicable'), 14);
  // The seven logins of the pooler went through it: the application alone does something else here.
  for (const login of logins.filter(({ pool }) => pool !== null)) {
    assert.match(pooler.log(), new RegExp(`user=${login.name}\\b`), login.name);
  }
  // And so does every caller: with no pooler to reach, nothing is probed.
  await assert.rejects(
    isolation(
      setting({
        pooler: { ...pooler, url: () => 'postgres://rcm_application@127.0.0.1:1/nothing' },
        only: ['sample.letterhead'],
      }),
    ),
  );
  const holdsNothing = [
    'rcm_migration',
    'rcm_resolve',
    'rcm_sign_in',
    'rcm_queue',
    'rcm_job_interactive',
    'rcm_job_normal',
    'rcm_job_bulk',
  ];
  for (const login of logins) {
    assert.match(
      server.script(
        database,
        login.name,
        `SELECT count(*) FROM sample.paper${login.pool === null ? ';' : ' \\bind \\g'}\n\\echo :SQLSTATE`,
        login.pool !== null,
      ),
      holdsNothing.includes(login.name) ? /^42501$/ : /^0\n00000$/,
      login.name,
    );
  }
  // The pair: the same read with a scope gives rows.
  server.sql(database, 'ALTER TABLE sample.paper DISABLE ROW LEVEL SECURITY');
  try {
    const findings = await isolation(setting({ only: ['sample.paper'] }));
    assert.ok(findings.includes('sample.paper: rcm_application: P9: a read with no scope: 3 rows'));
    assert.ok(findings.includes('sample.paper: rcm_emergency: P9: a read with no scope: 3 rows'));
    assert.ok(
      findings.includes('sample.paper: rcm_application: P9: an update with no scope: 3 rows'),
    );
    assert.ok(
      findings.includes('sample.paper: rcm_application: P9: a removal with no scope: 3 rows'),
    );
    assert.ok(
      findings.includes('sample.paper: rcm_application: P9: an insert with no scope: 1 rows'),
    );
  } finally {
    server.sql(database, 'ALTER TABLE sample.paper ENABLE ROW LEVEL SECURITY');
  }
});

/** The policy of the application for a command, as the generator names it. */
const policy = (command: string): string => `rcm_application_${command}`;
const firmOnly = 'firm_id = (select platform.scope_firm())';
/** Puts a sample table back as it was made: its owner, its row security, its policies and rights. */
const remade = (name: string): string => {
  const table = shapeTables.find((one) => one.name === name);
  assert.ok(table);
  return `
    ALTER TABLE ${name} OWNER TO rcm_owner_tables;
    REVOKE ALL ON ${name} FROM rcm_application, rcm_emergency;
    DO $$ DECLARE one record; BEGIN
      FOR one IN SELECT policyname FROM pg_policies WHERE schemaname || '.' || tablename = '${name}' LOOP
        EXECUTE format('DROP POLICY %I ON ${name}', one.policyname);
      END LOOP;
    END $$;
    SET ROLE rcm_owner_tables;
    ${render(table)}
    RESET ROLE;`;
};

/**
 * Each weakness: the table, what is done to it, how it is undone, the probes that must
 * find it, and the caller whose read must show it.
 */
const weaknesses: {
  name: string;
  table: string;
  done: string;
  undone?: string;
  by: string[];
  as?: string;
  says?: string[];
}[] = [
  {
    name: 'W1 the policy dropped and one that shows all put in its place',
    table: 'sample.folder',
    done: `DROP POLICY ${policy('select')} ON sample.folder;
           CREATE POLICY ${policy('select')} ON sample.folder FOR SELECT TO rcm_application USING (true);`,
    by: ['P1', 'P8', 'P9'],
  },
  {
    name: 'W2 row security not forced, with the login made owner',
    table: 'sample.paper',
    done: `ALTER TABLE sample.paper NO FORCE ROW LEVEL SECURITY;
           ALTER TABLE sample.paper OWNER TO rcm_application;`,
    by: ['P1', 'P2', 'P3', 'P4', 'P5', 'P8', 'P9'],
  },
  {
    name: 'W3 row security switched off',
    table: 'sample.preference',
    done: 'ALTER TABLE sample.preference DISABLE ROW LEVEL SECURITY;',
    by: ['P1', 'P2', 'P3', 'P4', 'P5', 'P8', 'P9'],
    says: [': P2: a row beyond the boundary ', ': P3: a row beyond the boundary '],
  },
  {
    name: 'W4 the check of written rows made true',
    table: 'sample.paper',
    done: `ALTER POLICY ${policy('insert')} ON sample.paper WITH CHECK (true);
           ALTER POLICY ${policy('update')} ON sample.paper WITH CHECK (true);`,
    by: ['P4', 'P5', 'P9'],
  },
  {
    name: 'W5 the practice policy comparing the firm only',
    table: 'sample.paper',
    done: `ALTER POLICY ${policy('select')} ON sample.paper USING (${firmOnly});`,
    by: ['P1', 'P8'],
    as: 'staffA1',
  },
  {
    name: 'W6 the permission left out of a firm policy',
    table: 'sample.folder',
    done: `ALTER POLICY ${policy('select')} ON sample.folder USING (${firmOnly});`,
    by: ['P1', 'P8'],
    as: 'staffA1',
  },
  {
    name: 'W7 the account policy comparing the firm only',
    table: 'sample.preference',
    done: `ALTER POLICY ${policy('select')} ON sample.preference USING (${firmOnly});`,
    by: ['P1', 'P8'],
    as: 'a',
  },
  {
    name: 'W8 a read granted on a table of no login',
    table: 'sample.server_key',
    done: 'GRANT SELECT ON sample.server_key TO rcm_application;',
    by: ['P1', 'P9'],
  },
  {
    name: 'W9 a foreign key without the firm',
    table: 'sample.paper',
    done: `ALTER TABLE sample.folder ADD CONSTRAINT folder_alone UNIQUE (id);
           ALTER TABLE sample.paper DROP CONSTRAINT paper_folder;
           ALTER TABLE sample.paper ADD CONSTRAINT paper_folder FOREIGN KEY (folder_id) REFERENCES sample.folder (id);`,
    undone: `ALTER TABLE sample.paper DROP CONSTRAINT paper_folder;
             ALTER TABLE sample.paper ADD CONSTRAINT paper_folder
               FOREIGN KEY (firm_id, folder_id) REFERENCES sample.folder (firm_id, id);
             ALTER TABLE sample.folder DROP CONSTRAINT folder_alone;`,
    by: ['P6'],
  },
  {
    name: 'W10 a unique index without the firm',
    table: 'sample.folder',
    done: `ALTER TABLE sample.folder DROP CONSTRAINT folder_label;
           ALTER TABLE sample.folder ADD CONSTRAINT folder_label UNIQUE (label);`,
    undone: `ALTER TABLE sample.folder DROP CONSTRAINT folder_label;
             ALTER TABLE sample.folder ADD CONSTRAINT folder_label UNIQUE (firm_id, label);`,
    by: ['P7'],
  },
  {
    name: 'W11 a policy that shows all rows when there is no scope',
    table: 'sample.paper',
    done: `ALTER POLICY ${policy('select')} ON sample.paper
             USING ((select platform.scope_firm()) IS NULL OR ${firmOnly});`,
    by: ['P1', 'P8', 'P9'],
  },
  // From here on the read policy stands: only a write that reads no column feels these.
  {
    name: 'W12 the update policy reaching every row, its check kept',
    table: 'sample.paper',
    done: `ALTER POLICY ${policy('update')} ON sample.paper USING (true);`,
    by: ['P2', 'P9'],
  },
  {
    name: 'W13 the update policy open on a table with a list of columns',
    table: 'sample.stamp',
    done: `ALTER POLICY ${policy('update')} ON sample.stamp USING (true) WITH CHECK (true);`,
    by: ['P2', 'P9'],
  },
  {
    name: 'W14 the update policy comparing the firm only',
    table: 'sample.stamp',
    done: `ALTER POLICY ${policy('update')} ON sample.stamp USING (${firmOnly}) WITH CHECK (${firmOnly});`,
    by: ['P2'],
  },
  {
    name: 'W15 the removal policy comparing the firm only',
    table: 'sample.paper',
    done: `ALTER POLICY ${policy('delete')} ON sample.paper USING (${firmOnly});`,
    by: ['P3'],
  },
  {
    name: 'W16 the removal policy open on a table that others refer to',
    table: 'sample.folder',
    done: `ALTER POLICY ${policy('delete')} ON sample.folder USING (true);`,
    by: ['P3', 'P9'],
  },
  {
    name: 'W17 the check of new rows made true on a table keyed by its practice',
    table: 'sample.desk',
    done: `ALTER POLICY ${policy('insert')} ON sample.desk WITH CHECK (true);`,
    by: ['P4', 'P9'],
  },
  {
    name: 'W18 a unique index without the firm on a column that may be empty',
    table: 'sample.paper',
    done: `ALTER TABLE sample.paper DROP CONSTRAINT paper_ref;
           ALTER TABLE sample.paper ADD CONSTRAINT paper_ref UNIQUE (ref);`,
    undone: `ALTER TABLE sample.paper DROP CONSTRAINT paper_ref;
             ALTER TABLE sample.paper ADD CONSTRAINT paper_ref UNIQUE (firm_id, ref);`,
    by: ['P7'],
  },
  {
    name: 'W19 the foreign key to the practice without the firm',
    table: 'sample.paper',
    done: `ALTER TABLE sample.paper DROP CONSTRAINT paper_practice;
           ALTER TABLE sample.paper ADD CONSTRAINT paper_practice
             FOREIGN KEY (practice_id) REFERENCES identity.practice (id);`,
    undone: `ALTER TABLE sample.paper DROP CONSTRAINT paper_practice;
             ALTER TABLE sample.paper ADD CONSTRAINT paper_practice
               FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id);`,
    by: ['P6'],
  },
  {
    name: 'W20 writes granted on a table of no login',
    table: 'sample.server_key',
    done: 'GRANT INSERT, UPDATE, DELETE ON sample.server_key TO rcm_application;',
    by: ['P9'],
  },
  {
    name: 'W21 the right to empty a table',
    table: 'sample.paper',
    done: 'GRANT TRUNCATE ON sample.paper TO rcm_emergency;',
    by: ['P9'],
  },
  {
    // The reference with the firm still refuses, and under another name than for no row:
    // the caller learns that the row of the other firm exists.
    name: 'W22 a second foreign key without the firm, asked before the first',
    table: 'sample.paper',
    done: `ALTER TABLE sample.folder ADD CONSTRAINT folder_alone UNIQUE (id);
           ALTER TABLE sample.paper DROP CONSTRAINT paper_folder;
           ALTER TABLE sample.paper ADD CONSTRAINT paper_folder_alone
             FOREIGN KEY (folder_id) REFERENCES sample.folder (id);
           ALTER TABLE sample.paper ADD CONSTRAINT paper_folder
             FOREIGN KEY (firm_id, folder_id) REFERENCES sample.folder (firm_id, id);`,
    undone: `ALTER TABLE sample.paper DROP CONSTRAINT paper_folder_alone;
             ALTER TABLE sample.folder DROP CONSTRAINT folder_alone;`,
    by: ['P6'],
    says: [
      'folder_id to a row of another firm: refused 23503 paper_folder; to no row: refused 23503 paper_folder_alone',
    ],
  },
  {
    name: 'W23 the rows of the firm kept from who holds named practices',
    table: 'sample.notice',
    done: `ALTER POLICY ${policy('select')} ON sample.notice
             USING (${firmOnly} and ((select platform.scope_all())
                    or practice_id = any((select platform.scope_practices())::uuid[])));`,
    by: ['P1', 'P8'],
    as: 'staffA1',
  },
  {
    name: 'W24 the rows of a practice taken for rows of the firm',
    table: 'sample.notice',
    done: `ALTER POLICY ${policy('select')} ON sample.notice USING (${firmOnly});`,
    by: ['P1', 'P8'],
    as: 'staffA1',
  },
  {
    name: 'W25 a row without a practice taken for any firm',
    table: 'sample.notice',
    done: `ALTER POLICY ${policy('insert')} ON sample.notice
             WITH CHECK (practice_id is null or ${firmOnly} and ((select platform.scope_all())
                         or practice_id = any((select platform.scope_practices())::uuid[])));`,
    by: ['P4'],
  },
];

/** What a finding may hold: names, counts and codes. */
const plain = /^[a-z_.]+: (?:\w+: P[1-9]: [\w ,.':;]+|[\w ]+)$/;

test('isolation: each seeded weakness of each shape is found [ADR-002]', async (t) => {
  assert.equal(weaknesses.length, 25);
  assert.deepEqual(
    weaknesses.map(({ name }) => name.split(' ')[0]),
    Array.from({ length: weaknesses.length }, (_, index) => `W${String(index + 1)}`),
  );
  const texts = seeded.rows.flatMap(({ values }) =>
    Object.values(values).filter((value) => value !== null && /[a-z]_[a-z]|ZZSYN/.test(value)),
  );
  for (const { name, table, done, undone, by, as, says } of weaknesses) {
    server.sql(database, done);
    let findings: string[];
    try {
      findings = await isolation(setting({ only: [table] }));
    } finally {
      server.sql(database, `${undone ?? ''}\n${remade(table)}`);
    }
    const foundBy = [
      ...new Set(findings.map((finding) => /: (P\d)[: ]/.exec(finding)?.[1] ?? 'none')),
    ].sort();
    t.diagnostic(`${name}: ${String(findings.length)} findings by ${foundBy.join(' ')}`);
    // Every probe that can feel the weakness does, and no other.
    assert.deepEqual(foundBy, by, `${name}: ${findings.join(' | ')}`);
    if (as !== undefined) {
      assert.ok(
        findings.some((finding) => finding.startsWith(`${table}: ${as}: P1: `)),
        `${name}: not found as ${as}`,
      );
    }
    for (const said of says ?? []) {
      assert.ok(
        findings.some((finding) => finding.includes(said)),
        `${name}: nothing says ${said}: ${findings.join(' | ')}`,
      );
    }
    // [R7] Names, counts and codes only: nothing a row holds.
    for (const finding of findings) {
      assert.match(finding, plain, name);
      assert.ok(!texts.some((text) => finding.includes(text ?? '')), `${name}: ${finding}`);
    }
  }
  // Every weakness was undone: the suite finds nothing again.
  assert.deepEqual(await isolation(setting({ only: shapeTables.map(({ name }) => name) })), []);
});

test('isolation: a row of the firm is of everybody in it, a practice of who holds it [SR-P2-014, NFR-ISO]', async () => {
  const db = openDatabase({
    connectionString: pooler.url(database, 'rcm_application'),
    tables: all,
    connections: 1,
  });
  const [A1, A2, B1] = places.map(({ practice }) => seeded.practice(practice));
  const [A, B] = [seeded.firm('A'), seeded.firm('B')];
  const as = async <T>(name: string, work: (tx: Transaction) => Promise<T>): Promise<T> => {
    const { token } = callers.find((caller) => caller.name === name) ?? assert.fail(name);
    const answer = await db.inScope(token, work);
    assert.ok(answer.opened, name);
    return answer.value;
  };
  const seen = (name: string): Promise<unknown[]> =>
    as(name, async (tx) =>
      (
        await tx.query<{ firm: string; practice: string | null }>(
          'SELECT firm_id AS firm, practice_id AS practice FROM sample.notice ORDER BY practice_id',
        )
      ).map(({ firm, practice }) => `${firm} ${practice ?? 'of the firm'}`),
    );
  const listed = (firm: string, ...practices: (string | undefined)[]): string[] => [
    ...practices.map((practice) => `${firm} ${practice ?? ''}`).sort(),
    `${firm} of the firm`,
  ];
  const added = async (name: string, firm: string, practice: string | null): Promise<string> => {
    const undo = new Error('undone');
    try {
      return await as(name, async (tx) => {
        await tx.query(
          "INSERT INTO sample.notice (firm_id, practice_id, label, note) VALUES ($1, $2, 'new', 'new')",
          [firm, practice],
        );
        throw undo;
      });
    } catch (error) {
      return error === undo ? 'taken' : String((error as { code?: unknown }).code);
    }
  };
  try {
    assert.deepEqual(await seen('staffA1'), listed(A, A1));
    assert.deepEqual(await seen('adminA'), listed(A, A1, A2));
    assert.deepEqual(await seen('adminB'), listed(B, B1));
    // The bystander of the other practice, by the assignment that was made for that place.
    assert.deepEqual(await seen('b'), listed(A, A2));

    assert.equal(await added('staffA1', A, A1 ?? null), 'taken');
    assert.equal(await added('staffA1', A, A2 ?? null), '42501');
    // Who may change something of the firm is a question of a permission, not of practices.
    assert.equal(await added('staffA1', A, null), 'taken');
    assert.equal(await added('staffA1', B, null), '42501');
    assert.equal(await added('adminA', B, B1 ?? null), '42501');
  } finally {
    await db.end();
  }
});

test('isolation: a permission makes a row the caller’s as far as its mark reaches, and a policy that forgets the mark is found [FR-P2-022, SR-P2-057]', async () => {
  const permission = 'sample.folder.manage';
  const holder = (mark: string, everyPractice = false, name = permission): Principal =>
    ({
      firmId: 'A',
      everyPractice,
      practices: ['A1'],
      permissions: [{ name, mark }],
    }) as Partial<Principal> as Principal;
  const row = (practice: string | null, firm = 'A') => ({ firm, practice, account: null });
  // Each row: of the firm, of an assigned practice, of another practice, of another firm.
  const rows = [row(null), row('A1'), row('A2'), row('A1', 'B')];
  const shape = { by: 'firm', permission, practice: 'practice_id' } as const;
  for (const [who, own] of [
    [holder('firm'), [true, true, true, false]],
    [holder('assigned'), [false, true, false, false]],
    [holder('assigned', true), [false, true, true, false]],
    [holder('team'), [false, false, false, false]],
    [holder('own', true), [false, false, false, false]],
    [holder('firm', true, 'sample.folder.view'), [false, false, false, false]],
  ] as const) {
    assert.deepEqual(
      rows.map((one) => isOwn(shape, one, who)),
      own,
    );
  }

  // The suite itself, with the marks of the two administrators changed.
  const markAll = (mark: string): string =>
    server.sql(
      database,
      `UPDATE identity.role_permission SET scope_mark = '${mark}'
        WHERE role_id = (SELECT id FROM identity.role WHERE code = 'cast_administrator')`,
    );
  const table = 'identity.practice_assignment';
  const reads = (using: string): string =>
    server.sql(database, `ALTER POLICY ${policy('select')} ON ${table} USING (${using})`);
  const asMade = server.sql(
    database,
    `SELECT qual FROM pg_policies WHERE policyname = '${policy('select')}' AND schemaname || '.' || tablename = '${table}'`,
  );
  markAll('assigned');
  try {
    assert.deepEqual(await isolation(setting({ only: [table, 'identity.location_setting'] })), []);
    reads(
      `${firmOnly} and (select platform.scope_has('practice.assign')) and (select platform.scope_is_of_staff())`,
    );
    const findings = await isolation(setting({ only: [table] }));
    for (const caller of ['adminA', 'adminB']) {
      for (const probe of ['P1: reads', 'P8: copies']) {
        assert.ok(
          findings.some((finding) => finding.startsWith(`${table}: ${caller}: ${probe}`)),
          `${caller} ${probe}: ${findings.join(' | ')}`,
        );
      }
    }
  } finally {
    reads(asMade);
    markAll('firm');
  }
  assert.deepEqual(await isolation(setting({ only: [table] })), []);
});

test('isolation: a wall that keeps a caller from its own rows is found too', async () => {
  server.sql(
    database,
    `ALTER POLICY ${policy('select')} ON sample.preference USING (false);
     ALTER POLICY ${policy('insert')} ON sample.preference WITH CHECK (false);`,
  );
  let findings: string[];
  try {
    findings = await isolation(setting({ only: ['sample.preference'] }));
  } finally {
    server.sql(database, remade('sample.preference'));
  }
  for (const expected of [
    'sample.preference: a: P1: reads 0 rows of others and lacks 1 of its own',
    'sample.preference: a: P2: a row of its own: 0 rows',
    'sample.preference: a: P3: a row of its own: 0 rows',
    'sample.preference: a: P4: a row of its own: refused 42501',
    'sample.preference: a: P8: copies 0 rows of others and lacks 1 of its own',
    'sample.preference: P4 was shown from one side only',
  ]) {
    assert.ok(findings.includes(expected), `${expected}; found: ${findings.join(' | ')}`);
  }

  // Kept out for another reason than the policy is not kept out by the wall.
  server.sql(
    database,
    `ALTER POLICY ${policy('insert')} ON sample.preference
       WITH CHECK (1 / (length(note) - length(note)) = 1);`,
  );
  try {
    findings = await isolation(setting({ only: ['sample.preference'] }));
  } finally {
    server.sql(database, remade('sample.preference'));
  }
  for (const expected of [
    'sample.preference: a: P4: a row in a place of others: refused 22012',
    'sample.preference: rcm_application: P9: an insert with no scope: 22012',
  ]) {
    assert.ok(findings.includes(expected), `${expected}; found: ${findings.join(' | ')}`);
  }

  // A right the application holds and no probe tried is a finding, unless written down.
  const declared = all.map((table) =>
    table.name === 'sample.stamp'
      ? { ...table, rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] } }
      : table,
  ) satisfies Table[];
  const untried = 'sample.stamp: the right INSERT is held and P4 never ran';
  assert.deepEqual(await isolation(setting({ tables: declared, only: ['sample.stamp'] })), [
    untried,
  ]);
  assert.deepEqual(
    await isolation(
      setting({ tables: declared, only: ['sample.stamp'], unprobed: { 'sample.stamp': ['P4'] } }),
    ),
    [],
  );
});

test('isolation: a read that is refused, and a reference looked at only at the end, are findings', async () => {
  // The right to read one column alone: the keys cannot be read, by a query or by a copy.
  server.sql(
    database,
    `REVOKE SELECT ON sample.folder FROM rcm_application;
     GRANT SELECT (label) ON sample.folder TO rcm_application;`,
  );
  let findings: string[];
  try {
    findings = await isolation(setting({ only: ['sample.folder'] }));
  } finally {
    server.sql(database, remade('sample.folder'));
  }
  for (const expected of [
    'sample.folder: adminA: P1: the read was refused 42501',
    'sample.folder: adminA: P8: the copy ended with 42501',
  ]) {
    assert.ok(findings.includes(expected), `${expected}; found: ${findings.join(' | ')}`);
  }

  // A foreign key without the firm that is looked at when the transaction ends: a row of
  // another firm and no row at all are both taken at first, and that is found.
  const paperFolder = (columns: string, parent: string, when = ''): string =>
    `ALTER TABLE sample.paper DROP CONSTRAINT paper_folder;
     ALTER TABLE sample.paper ADD CONSTRAINT paper_folder
       FOREIGN KEY (${columns}) REFERENCES sample.folder (${parent}) ${when};`;
  server.sql(
    database,
    `ALTER TABLE sample.folder ADD CONSTRAINT folder_alone UNIQUE (id);
     ${paperFolder('folder_id', 'id', 'DEFERRABLE INITIALLY DEFERRED')}`,
  );
  try {
    findings = await isolation(setting({ only: ['sample.paper'] }));
  } finally {
    server.sql(
      database,
      `${paperFolder('firm_id, folder_id', 'firm_id, id')}
       ALTER TABLE sample.folder DROP CONSTRAINT folder_alone;`,
    );
  }
  assert.ok(
    findings.includes(
      'sample.paper: adminA: P6: folder_id to a row of another firm: 1 rows; to no row: 1 rows',
    ),
    findings.join(' | '),
  );
  assert.deepEqual(await isolation(setting({ only: ['sample.folder', 'sample.paper'] })), []);
});

test('isolation: every boundary of every table has a caller on each side [X8]', async () => {
  const boundary = (findings: string[]): string[] =>
    findings.filter((finding) => finding.includes('no caller shows the boundary'));
  // Without the one who holds a single practice and no permission, and without the
  // bystanders, two boundaries have nobody they keep out.
  const administrators = callers.filter(({ name }) => name.startsWith('admin'));
  assert.deepEqual(
    boundary(
      await isolation(
        setting({
          callers: administrators,
          only: ['sample.paper', 'sample.folder', 'sample.preference'],
        }),
      ),
    ),
    [
      'sample.folder: no caller shows the boundary without the permission',
      'sample.paper: no caller shows the boundary other practice',
      'sample.preference: no caller shows the boundary other account',
    ],
  );
  // With nobody who holds the permission, no boundary of the table has someone who sees a row.
  const staff = callers.filter(({ name }) => name === 'staffA1');
  assert.deepEqual(
    boundary(await isolation(setting({ callers: staff, only: ['sample.folder'] }))),
    [
      'sample.folder: no caller shows the boundary other firm',
      'sample.folder: no caller shows the boundary without the permission',
    ],
  );
  // Each of the cast is who the cast says: the firm, the practices and the permissions.
  const db = openDatabase({
    connectionString: pooler.url(database, 'rcm_application'),
    tables: all,
    connections: 1,
  });
  try {
    const who = new Map<string, Principal>();
    for (const { name, token } of callers) {
      const answer = await db.inScope(token, (tx) => Promise.resolve(tx.principal));
      assert.ok(answer.opened, name);
      who.set(name, answer.value);
    }
    const [A, B] = [seeded.firm('A'), seeded.firm('B')];
    const stands = (name: string): [string, boolean, string[], boolean] => {
      const one = who.get(name);
      assert.ok(one, name);
      return [one.firmId, one.everyPractice, one.practices, one.permissions.length > 0];
    };
    assert.deepEqual(stands('adminA'), [A, true, [], true]);
    assert.deepEqual(stands('adminB'), [B, true, [], true]);
    assert.deepEqual(stands('staffA1'), [A, false, [seeded.practice('A1')], false]);
    // A bystander is of its place; what the generated rows grant it is not said here.
    assert.deepEqual(
      ['a', 'b', 'c'].map((name) => who.get(name)?.firmId),
      [A, A, B],
    );
  } finally {
    await db.end();
  }

  // A caller whose token opens nothing is a finding, not a silence.
  const stranger = { name: 'stranger', token: 'A'.repeat(43) };
  assert.ok(
    (
      await isolation(setting({ callers: [...callers, stranger], only: ['sample.letterhead'] }))
    ).includes('stranger: opens no scope'),
  );
});

/** Every declared table with its shape, written by hand: a change of shape is an edit here. */
const byHand: Record<string, Table['shape']['by']> = {
  'platform.schema_migration': 'platform',
  'platform.scope_key': 'platform',
  'platform.operation': 'platform',
  'platform.operator_table': 'platform',
  'platform.operator_table_version': 'platform',
  'platform.holiday_list': 'platform',
  'platform.holiday_list_day': 'platform',
  'platform.request_key': 'account',
  'platform.request_key_outcome': 'account',
  'identity.firm': 'tenant',
  'identity.practice': 'practice',
  'identity.account': 'account',
  'identity.session': 'none',
  'identity.passkey': 'none',
  'short.challenge': 'none',
  'identity.permission_key': 'platform',
  'identity.permission': 'platform',
  'identity.role_key': 'platform',
  'identity.role': 'platform',
  'identity.role_permission': 'platform',
  'identity.role_grant': 'firm',
  'identity.practice_assignment': 'firm',
  'identity.invitation': 'firm',
  'identity.location_setting': 'firm',
  'identity.job': 'none',
  'identity.job_practice': 'none',
  'identity.platform_job': 'none',
  'queue.step': 'none',
  'queue.platform_step': 'none',
  'queue.turn': 'none',
  'queue.step_kind': 'platform',
  'settings.setting': 'practice',
  'files.stored_object': 'practice',
  'files.upload': 'account',
  'files.received_file_live_key': 'none',
  'files.received_file': 'none',
  'files.part': 'none',
  'files.classification_and_link': 'none',
  'files.page': 'none',
  'files.page_mask': 'none',
  'files.text_page': 'none',
  'files.text_version': 'none',
  'files.text_version_state': 'none',
  'files.text_version_page': 'none',
  'files.confirmed_word': 'none',
  'files.text_flag': 'none',
  'files.retention_rule': 'none',
  'files.legal_hold': 'none',
  'files.ticket': 'none',
  'files.refused_file_record': 'none',
  'files.removal': 'none',
  'notice.notification': 'none',
  'notice.delivery': 'none',
  'notice.kind_recipient': 'platform',
  'audit.action': 'platform',
  'audit.record_type': 'platform',
  'audit.reason_code': 'platform',
  'audit.identity_record': 'none',
  'audit.event': 'none',
  'audit.event_record': 'none',
  'audit.event_unsealed': 'none',
};

test('isolation: the shape of every table is the one written here by hand [ADR-002]', () => {
  assert.deepEqual(Object.fromEntries(tables.map(({ name, shape }) => [name, shape.by])), byHand);
  // The suite was run on every one of them, and on each shape with every write.
  assert.deepEqual([...new Set(shapeTables.map(({ shape }) => shape.by))].sort(), [
    'account',
    'firm',
    'none',
    'platform',
    'practice',
    'tenant',
  ]);
  for (const probe of probes) {
    assert.ok(
      lines.some((line) => line.probes[probe].ran > 0),
      `${probe} never ran`,
    );
  }
});
