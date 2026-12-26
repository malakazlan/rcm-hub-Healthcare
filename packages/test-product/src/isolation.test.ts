import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { logins, render, tables, type Table } from '@rcm/schema';
import { startServer, type Pooler } from '@rcm/test-db';
import { cast, type Caller } from './cast.ts';
import { productDatabase, productPooler } from './index.ts';
import { isolation, probes, type Line, type Setting } from './isolation.ts';
import { seedRows, type Place, type Seeded } from './rows.ts';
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
  database = await productDatabase(server);
  server.sql(database, shapeSql);
  seeded = seedRows(server, database, all, places, { ...samples, ...shapeSamples });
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
  const without = lines.reduce((sum, line) => sum + line.probes.P9.ran, 0);
  assert.ok(without >= all.length * 2, `only ${String(without)} probes ran with no scope`);
  for (const login of logins) {
    assert.match(
      server.script(
        database,
        login.name,
        `SELECT count(*) FROM sample.paper${login.pool === null ? ';' : ' \\bind \\g'}\n\\echo :SQLSTATE`,
        login.pool !== null,
      ),
      login.name === 'rcm_migration' ? /^42501$/ : /^0\n00000$/,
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
];

/** What a finding may hold: names, counts and codes. */
const plain = /^[a-z_.]+: (?:\w+: P[1-9]: [\w ,.':;]+|[\w ]+)$/;

test('isolation: each seeded weakness of each shape is found [ADR-002]', async (t) => {
  assert.deepEqual(
    weaknesses.map(({ name }) => name.split(' ')[0]),
    Array.from({ length: 11 }, (_, index) => `W${String(index + 1)}`),
  );
  const texts = seeded.rows.flatMap(({ values }) =>
    Object.values(values).filter((value) => value !== null && /[a-z]_[a-z]|ZZSYN/.test(value)),
  );
  for (const { name, table, done, undone, by, as } of weaknesses) {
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
    // [R7] Names, counts and codes only: nothing a row holds.
    for (const finding of findings) {
      assert.match(finding, plain, name);
      assert.ok(!texts.some((text) => finding.includes(text ?? '')), `${name}: ${finding}`);
    }
  }
  // Every weakness was undone: the suite finds nothing again.
  assert.deepEqual(await isolation(setting({ only: shapeTables.map(({ name }) => name) })), []);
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
  'identity.firm': 'tenant',
  'identity.practice': 'practice',
  'identity.account': 'account',
  'identity.session': 'none',
  'identity.permission_key': 'platform',
  'identity.permission': 'platform',
  'identity.role_key': 'platform',
  'identity.role': 'platform',
  'identity.role_permission': 'platform',
  'identity.role_grant': 'firm',
  'identity.practice_assignment': 'firm',
  'identity.location_setting': 'firm',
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
