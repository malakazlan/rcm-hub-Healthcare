import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { openDatabase } from '@rcm/data';
import { asTablesOwner } from '@rcm/schema';
import { startServer } from '@rcm/test-db';
import { productDatabase, productPooler, tables as declared } from '@rcm/test-product';
import { runTables } from './command-run.ts';
import { holidays } from './reads.ts';
import { readBundle } from './bundle.ts';
import { bytes, changed, federal, owner } from './test-support/bundles.ts';
import { firmSql, token } from './test-support/firm.ts';

const server = startServer();
after(() => {
  server.stop();
});

const migrationAddress = 'RCM_DATABASE_MIGRATION_URL';
const timeLimit = 'RCM_DATABASE_TIME_LIMIT_SECONDS';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
/** Two invented people of the operator. */
const [accountA, accountB] = [uuid('0a'), uuid('0b')];

interface Answer {
  code: number | null;
  out: string[];
  err: string[];
}
const port = new URL(server.url('any')).port;
/** Stands where a password stands. Made at each run, so that no such value is in a file. */
const hidden = `kept${randomBytes(9).toString('hex')}`;

/** Every case goes through here, so the whole output of every case is searched. */
function searched(code: number | null, out: string, err: string): Answer {
  const all = `${out}${err}`;
  for (const told of [/postgres(?:ql)?:/i, /127\.0\.0\.1|localhost/, /@/, new RegExp(hidden)]) {
    assert.doesNotMatch(all, told);
  }
  assert.doesNotMatch(all, new RegExp(`\\b${port}\\b`));
  const lines = (text: string): string[] => {
    assert.ok(text === '' || text.endsWith('\n'), 'the last line is not ended');
    return text.split('\n').slice(0, -1);
  };
  return { code, out: lines(out), err: lines(err) };
}

type Input = Readable & { isTTY?: boolean };
const nothing = new Uint8Array();
const holding = (file: Uint8Array): Input => Readable.from([Buffer.from(file)]);

async function run(
  words: string[],
  environment: Record<string, string | undefined>,
  stdin: Input = holding(nothing),
): Promise<Answer> {
  let [out, err] = ['', ''];
  const code = await runTables(words, environment, {
    stdin,
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: (text: string) => (err += text) },
  });
  return searched(code, out, err);
}

const entry = join(import.meta.dirname, 'command.ts');
/** The program itself, with these variables and no other. Without a file its input stays open. */
function started(words: string[], environment: Record<string, string>, file?: Uint8Array) {
  const child = spawn(process.execPath, [entry, ...words], { env: environment, timeout: 60_000 });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  // It may end before it has read all that it is given.
  child.stdin.on('error', () => undefined);
  if (file !== undefined) child.stdin.end(file);
  const ended = once(child, 'close').then(() => searched(child.exitCode, out, err));
  return { child, ended };
}

const done = (...out: string[]): Answer => ({ code: 0, out, err: [] });
const failed = (code: number, ...err: string[]): Answer => ({ code, out: [], err });

const environmentOf = (database: string): Record<string, string> => ({
  [migrationAddress]: server.url(database, 'rcm_migration'),
});
const [first, load, show] = [bytes(federal()), ['load', '--by', accountA], ['show']];
const numbered = (version: number): Uint8Array =>
  changed((file) => {
    file.manifest.version = version;
  });
const hashOf = (file: Uint8Array): string => {
  const read = readBundle(file);
  assert.ok(read.ok);
  return read.sha256;
};
const releaseOf = (version: number, by: string, sha256: string): string[] => [
  ...['release', String(version), '--by', by, '--sha256', sha256],
];
const loaded = (version: number, sha256: string): Answer =>
  done(`loaded holiday_list version ${String(version)} sha256 ${sha256}`);

const tables = [
  'platform.operator_table_version',
  'platform.holiday_list',
  'platform.holiday_list_day',
];
/** Every row, each with the transaction that wrote it. */
const held = (database: string): string =>
  tables
    .map((table) => server.sql(database, `SELECT xmin, t::text FROM ${table} AS t ORDER BY 2`))
    .join('\n');
const counts = (database: string): number[] =>
  tables.map((table) => Number(server.sql(database, `SELECT count(*) FROM ${table}`)));
const storedHash = (database: string, version: number): string =>
  server.sql(
    database,
    `SELECT platform.operator_table_version_hash(id) FROM platform.operator_table_version
      WHERE version = ${String(version)}`,
  );
const comes = async (database: string, condition: string): Promise<void> => {
  const deadline = Date.now() + 30_000;
  while (server.sql(database, `SELECT ${condition}`) !== 't') {
    assert.ok(Date.now() < deadline, `it did not come: ${condition}`);
    await pause(50);
  }
};

const waitsForRun = "EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted)";
/** Does the work while another run holds the database, which may not rest for five seconds. */
const besideRun = (database: string, work: () => Promise<void>): Promise<void> =>
  asTablesOwner(server.url(database, 'rcm_migration'), async (query) => {
    const beat = setInterval(() => void query('SELECT 1'), 1000);
    try {
      await work();
    } finally {
      clearInterval(beat);
    }
  });

/** The source that was printed, by its rows: each code is taken back. */
const sourceOf = (out: string[]): string =>
  out
    .filter((line) => line.startsWith('  | '))
    .map((line) => line.slice(4))
    .join('')
    .replace(/\\(?:\\|u\{([0-9A-F]+)\})/g, (_, code?: string) =>
      code === undefined ? '\\' : String.fromCodePoint(Number.parseInt(code, 16)),
    );
/** The hash of what a person reads: the last line, which tells one, is left out. */
const hashOfPrinted = (out: string[]): string => {
  const read = out
    .slice(0, -1)
    .filter((line) => !line.startsWith(' '))
    .map((line) => (line.startsWith('source ') ? `${line}${sourceOf(out)}\n` : `${line}\n`));
  return createHash('sha256').update(read.join('')).digest('hex');
};
/** One database for all that is printed of sources: each is the next version there. */
let ofSources: Promise<string> | undefined;
let sourceVersion = 0;
const sources = (): Promise<string> => (ofSources ??= productDatabase(server));

/** What `show` says of the test bundle, but for its number and its people. */
const covers = 'applies_from 2027-01-01 covers 2027-01-01 to 2029-12-31 days 33';

test('tables command: a bundle on standard input is loaded, shown and released [FR-P6-057, SR-B11-09, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const hash = hashOf(first);
  const program = (...words: string[]): Promise<Answer> => started(words, environment, first).ended;
  assert.deepEqual(await program(...load), loaded(1, hash));
  assert.deepEqual(counts(database), [1, 3, 33]);
  assert.equal(storedHash(database, 1), hash);
  assert.deepEqual(
    await program('show'),
    done(`version 1 draft ${covers} prepared_by ${accountA} released_by -`),
  );

  const { code, out, err } = await program('show', '1');
  assert.deepEqual([code, err], [0, []]);
  assert.deepEqual(out.slice(0, 13), [
    'operator table version 1',
    'table holiday_list',
    'version 1',
    `owner ${owner}`,
    'source 66:',
    '  | An invented note on the list of federal holidays, 27 Decembe',
    '  | r 2026',
    'applies_from 2027-01-01',
    'covers_from 2027-01-01',
    'covers_to 2029-12-31',
    'list 2027 federal_2027',
    'day 2027-01-01',
    'day 2027-01-18',
  ]);
  // The hash of what a person reads, and not only one that is told.
  assert.equal(hashOfPrinted(out), hash);
  assert.equal(out.at(-1), `sha256 ${hash}`);
  assert.equal(out.length, 8 + 2 + 3 + 33 + 1);

  assert.deepEqual(await program(...releaseOf(1, accountB, hash)), done('released'));
  assert.deepEqual(
    await program('show'),
    done(`version 1 released ${covers} prepared_by ${accountA} released_by ${accountB}`),
  );
  assert.deepEqual((await program('show', '1')).out, out);
});

test('tables command: `show` lists every version by its number, and none is no line [LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.deepEqual(await run(show, environment), done());
  // Written past the package, and in another order. One is of another table.
  server.sql(
    database,
    `INSERT INTO platform.operator_table VALUES ('sample_list', 1, 'invented', 12, 'a test');
     INSERT INTO platform.operator_table_version (operator_table, version, owner, source, applies_from, prepared_by, state)
     SELECT 'holiday_list', n, '${accountA}', 'invented', '2027-01-01', '${accountA}', 'draft'
       FROM pg_catalog.generate_series(30, 1, -1) AS n;
     INSERT INTO platform.operator_table_version (operator_table, version, owner, source, applies_from, prepared_by, state)
     VALUES ('sample_list', 31, '${accountA}', 'invented', '2027-01-01', '${accountA}', 'draft')`,
  );
  const line = (version: number): string =>
    `version ${String(version)} draft applies_from 2027-01-01 covers every day days 0 prepared_by ${accountA} released_by -`;
  assert.deepEqual(
    await run(show, environment),
    done(...Array.from({ length: 30 }, (_, at) => line(at + 1))),
  );
  const open = await run(['show', '30'], environment);
  assert.deepEqual(open.out.slice(6), [
    ...['applies_from 2027-01-01', 'covers_from -', 'covers_to -'],
    `sha256 ${storedHash(database, 30)}`,
  ]);
  assert.deepEqual(await run(['show', '31'], environment), failed(1, 'show: not_found'));
});

test('tables command: each refusal is told by its word, and nothing is written [ST-B11-09, SR-B11-09, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const encoded = (text: string): Uint8Array => new TextEncoder().encode(text);
  const file = federal();
  const notBundles: [Uint8Array, string][] = [
    [nothing, 'bundle: is not JSON'],
    [first.slice(0, -1), 'bundle: is not JSON'],
    [encoded(`${JSON.stringify(file)}{}`), 'bundle: is not JSON'],
    [new Uint8Array([0xff, 0xfe, ...first]), 'bundle: is not text in UTF-8'],
    [encoded('[]'), 'bundle: is not an object'],
    [bytes({ manifest: file.manifest }), 'bundle.content: is missing'],
    [
      bytes({ ...file, manifest: { ...file.manifest, version: 0 } }),
      'manifest.version: is not a whole number from 1 to 1000000',
    ],
  ];
  for (const [given, told] of notBundles) {
    assert.deepEqual(
      await run(load, environment, holding(given)),
      failed(1, `load: not_a_bundle ${told}`),
    );
  }
  assert.deepEqual(counts(database), [0, 0, 0]);
  const wrong = '0'.repeat(64);
  for (const words of [['show', '2'], releaseOf(2, accountB, wrong)]) {
    assert.deepEqual(await run(words, environment), failed(1, `${words[0] ?? ''}: not_found`));
  }

  const second = numbered(2);
  // A mark before the text is none of its signs.
  const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...second]);
  assert.deepEqual(await run(load, environment, holding(marked)), loaded(2, hashOf(second)));
  // One without a list, which no bundle can be.
  server.sql(
    database,
    `INSERT INTO platform.operator_table_version (operator_table, version, owner, source, applies_from, prepared_by, state)
     VALUES ('holiday_list', 3, '${accountA}', 'invented', '2027-01-01', '${accountA}', 'draft')`,
  );
  const before = held(database);
  const other = changed((changing) => {
    changing.manifest.version = 2;
    changing.content.lists.pop();
  });
  const refusals: [string[], Uint8Array, string][] = [
    [load, second, 'load: exists, the same content'],
    [['load', '--by', accountB], other, 'load: exists, other content'],
    [load, first, 'load: not_higher'],
    [releaseOf(2, accountA, hashOf(second)), nothing, 'release: same_person'],
    [releaseOf(2, accountB, wrong), nothing, 'release: other_content'],
    [releaseOf(3, accountB, storedHash(database, 3)), nothing, 'release: empty'],
    [releaseOf(4, accountB, wrong), nothing, 'release: not_found'],
    [['show', '4'], nothing, 'show: not_found'],
  ];
  for (const [words, given, told] of refusals) {
    assert.deepEqual(await run(words, environment, holding(given)), failed(1, told));
  }
  assert.equal(held(database), before);

  const right = releaseOf(2, accountB, hashOf(second));
  assert.deepEqual(await run(right, environment), done('released'));
  const released = held(database);
  assert.deepEqual(await run(right, environment), failed(1, 'release: not_draft'));
  assert.deepEqual(
    await run(load, environment, holding(second)),
    failed(1, 'load: exists, the same content'),
  );
  assert.equal(held(database), released);
  // The program ends with the code of its word.
  assert.deepEqual(
    await started(right, environment, nothing).ended,
    failed(1, 'release: not_draft'),
  );
});

test('tables command: a wrong use ends with 2 before a connection is opened, and is not repeated [NFR-OPS, LD-182]', async (t) => {
  let knocks = 0;
  const door = createServer((socket) => {
    knocks += 1;
    socket.destroy();
  }).listen(0, '127.0.0.1');
  t.after(() => door.close());
  await once(door, 'listening');
  const address = (number: number): string =>
    `postgres://rcm_migration:${hidden}@127.0.0.1:${String(number)}/rcm`;
  const environment = { [migrationAddress]: address((door.address() as AddressInfo).port) };

  const usage = [
    'load --by <uuid>, with the bundle on standard input',
    'show [<version>]',
    'release <version> --by <uuid> --sha256 <64 small hex letters>',
  ];
  const hash = 'a'.repeat(64);
  const by = ['--by', accountA];
  for (const [words, reason] of [
    [[], 'the word is none that is known'],
    [[''], 'the word is none that is known'],
    [[hidden], 'the word is none that is known'],
    [['toString'], 'the word is none that is known'],
    [[' load', ...by], 'the word is none that is known'],
    [['load'], '--by is not given once'],
    [['load', ...by, ...by], '--by is not given once'],
    [['load', '--by'], 'an option is not known, or has no value'],
    [['load', '--by', '--sha256', hash], 'an option is not known, or has no value'],
    [['load', ...by, '--force'], 'an option is not known, or has no value'],
    [['load', ...by, `--table=${hidden}`], 'an option is not known, or has no value'],
    [['load', ...by, '--sha256', hash], '--sha256 is not for this word'],
    [['load', ...by, 'bundle.json'], 'there is a word too many'],
    [['load', '--by', ''], '--by is not an identifier in small letters'],
    [['load', '--by', hidden], '--by is not an identifier in small letters'],
    [['load', '--by', ` ${accountA}`], '--by is not an identifier in small letters'],
    [['load', '--by', `${accountA} `], '--by is not an identifier in small letters'],
    [['load', '--by', `${accountA}\n`], '--by is not an identifier in small letters'],
    [['load', '--by', accountA.toUpperCase()], '--by is not an identifier in small letters'],
    [['show', '1', '2'], 'there is a word too many'],
    [['show', '1', ...by], '--by is not for this word'],
    ...['', '0', '01', '1.0', '1e3', '+1', ' 1', '1 ', '1\n', '1000001', '9999999', 'x'].map(
      (version) => [['show', version], 'the version is not a whole number from 1 to 1000000'],
    ),
    [['show', '-1'], 'an option is not known, or has no value'],
    [['release', ...by, '--sha256', hash], 'the version is not a whole number from 1 to 1000000'],
    [releaseOf(0, accountB, hash), 'the version is not a whole number from 1 to 1000000'],
    [[...releaseOf(1, accountB, hash), '2'], 'there is a word too many'],
    [['release', '1', ...by], '--sha256 is not given once'],
    [['release', '1', '--sha256', hash], '--by is not given once'],
    [[...releaseOf(1, accountB, hash), '--sha256', hash], '--sha256 is not given once'],
    ...['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), ` ${hash}`].map(
      (wrong) => [releaseOf(1, accountB, wrong), '--sha256 is not of 64 small hex letters'],
    ),
  ] as [string[], string][]) {
    const { code, out, err } = await run(words, environment);
    assert.deepEqual([code, out], [2, []], words.join(' '));
    assert.equal(err[0], `shipped-tables: ${reason}`, words.join(' '));
    for (const line of usage) assert.ok(err.some((one) => one.includes(line)));
    assert.ok(err.some((one) => one.includes('load one with a higher version')));
    assert.ok(
      err.includes('`exists, the same content` does not compare who prepared it: `show` tells.'),
    );
  }

  const terminal = Object.assign(holding(first), { isTTY: true });
  const typed = await run(load, environment, terminal);
  assert.deepEqual(
    [typed.code, typed.err[0]],
    [2, 'shipped-tables: the bundle is a file on standard input, and not typed'],
  );
  assert.equal(terminal.readableDidRead, false);

  const words = [load, show, ['show', '1'], releaseOf(1, accountB, hash)];
  for (const each of words) {
    const word = each[0] ?? '';
    for (const none of [undefined, '', `postgres://rcm_migration:${hidden}@127.0.0.1`]) {
      const stdin = holding(first);
      assert.deepEqual(
        await run(each, { [migrationAddress]: none }, stdin),
        failed(
          2,
          `${word}: ${migrationAddress} must hold the address of the database, with a role and a database in it`,
        ),
      );
      assert.equal(stdin.readableDidRead, false);
    }
    assert.deepEqual(
      await run(each, { ...environment, [timeLimit]: '0' }, holding(first)),
      failed(2, `${word}: ${timeLimit} must be a whole number from 1 to 3600, or not be set`),
    );
  }
  assert.equal(knocks, 0);
  // The program ends with that code too.
  assert.equal((await started(['up'], environment).ended).code, 2);

  // With all of it right there is an attempt, and what is not a bundle needs none.
  assert.equal((await run(load, environment, holding(nothing))).code, 1);
  assert.equal(knocks, 0);
  assert.equal((await run(show, environment)).code, 3);
  assert.equal(knocks, 1);
});

test('tables command: a bundle has at most 3,000,000 bytes, and no more is read than shows it [FR-P6-057, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const padded = (length: number): Uint8Array =>
    Buffer.concat([first, Buffer.alloc(length - first.length, ' ')]);
  const tooLarge = failed(1, 'load: not_a_bundle bundle: is larger than 3 MB');
  assert.deepEqual(await run(load, environment, holding(padded(3_000_001))), tooLarge);

  // One that goes on for far longer is left where it is too large.
  let given = 0;
  const long = new Readable({
    read() {
      given += 65_536;
      this.push(given < 20_000_000 ? Buffer.alloc(65_536, ' ') : null);
    },
  });
  assert.deepEqual(await run(load, environment, long), tooLarge);
  assert.ok(given < 3_300_000, String(given));
  assert.ok(long.destroyed);
  const { child, ended } = started(load, environment);
  child.stdin.write(padded(3_000_001));
  assert.deepEqual(await ended, tooLarge);
  assert.deepEqual(counts(database), [0, 0, 0]);

  const largest = padded(3_000_000);
  assert.deepEqual(await started(load, environment, largest).ended, loaded(1, hashOf(first)));
});

const printed = async (source: string): Promise<{ rows: string[]; out: string[] }> => {
  const database = await sources();
  const file = changed(({ manifest }) => {
    manifest.version = sourceVersion += 1;
    manifest.source = source;
  });
  const environment = environmentOf(database);
  assert.deepEqual(
    await run(load, environment, holding(file)),
    loaded(sourceVersion, hashOf(file)),
  );
  const { code, out } = await run(['show', String(sourceVersion)], environment);
  assert.equal(code, 0);
  const rows = out.filter((line) => line.startsWith(' '));
  assert.deepEqual(out.slice(4, 5 + rows.length), [
    `source ${String(Buffer.byteLength(source))}:`,
    ...rows,
  ]);
  assert.equal(out.length, 8 + rows.length + 3 + 33 + 1);
  assert.equal(sourceOf(out), source, 'what is printed is another source');
  assert.equal(hashOfPrinted(out), hashOf(file));
  assert.equal(out.at(-1), `sha256 ${hashOf(file)}`);
  return { rows: rows.map((row) => row.slice(4)), out };
};

test('tables command: the source stands apart, and no row of it can be taken for another line [SR-B11-09, LD-182]', async () => {
  // One that began a new row of 80 columns with a day, behind signs and behind wide signs.
  const day = 'day 2027-07-04';
  const signs = `${'x'.repeat(69)}${day}${' '.repeat(66)}${day}${'.'.repeat(66)}${day}`;
  const padded = signs.padEnd(472, ' ');
  assert.equal(Buffer.byteLength(padded), 472);
  const wide = `${'日'.repeat(38)}${day}${'😀'.repeat(33)}list 2027 federal_2027`;
  const lines = `A note\n${day}\nlist 2027 x\nsha256 ${'0'.repeat(64)}\r\u001b[2J${day}\u0085${day}`;
  for (const source of [padded, wide, lines]) {
    const { rows, out } = await printed(source);
    for (const row of rows) {
      // A sign that is not of ASCII can take two columns, and a row has to end before the 80th.
      const columns = Array.from(row).reduce((sum, sign) => sum + (sign < '\u0080' ? 1 : 2), 0);
      assert.ok(columns <= 60, row);
      assert.doesNotMatch(row, /^ | $|^$/, 'a space that nobody sees');
    }
    assert.ok(out.filter((line) => line.startsWith(' ')).every((line) => line.startsWith('  | ')));
    assert.equal(out.filter((line) => line.startsWith('day ')).length, 33);
    assert.equal(out.filter((line) => line.startsWith('list ')).length, 3);
    assert.equal(out.filter((line) => /^(?:applies_from|covers_|sha256 )/.test(line)).length, 4);
  }
});

test('tables command: two sources that differ are never printed the same [SR-B11-09, LD-182]', async () => {
  const typed = await printed('x\ny\nz\n\\u200b');
  const hiding = await printed('x\\ny\\nz\\n\u200b');
  assert.deepEqual(typed.rows, ['x\\u{A}y\\u{A}z\\u{A}\\\\u200b']);
  assert.deepEqual(hiding.rows, ['x\\\\ny\\\\nz\\\\n\\u{200B}']);

  // What is not seen, or lies over its neighbour: control, format, private and unassigned
  // signs, marks, spaces and fillers, and the parts of which a Korean syllable is put together.
  const codes = [0x9, 0xa, 0xd, 0x1b, 0x7f, 0x85, 0x9b, 0xad, 0xa0, 0x300, 0x301, 0x34f]
    .concat([0x378, 0x115f, 0x1160, 0x1161, 0x11a8, 0x180e, 0x200b, 0x200d, 0x2003, 0x2028])
    .concat([0x2029, 0x202e, 0x2066, 0x20dd, 0x2800, 0x3000, 0x3164, 0xd7b0, 0xd7cb, 0xe000])
    .concat([0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xffff, 0x1d165, 0xe0001, 0xe0100, 0x10ffff]);
  for (let at = 0; at < codes.length; at += 8) {
    const some = codes.slice(at, at + 8);
    const { rows } = await printed(some.map((code) => `a${String.fromCodePoint(code)}`).join(''));
    assert.equal(
      rows.join(''),
      some.map((code) => `a\\u{${code.toString(16).toUpperCase()}}`).join(''),
    );
  }
  const stacked = await printed(`e${'\u0301\u0308'.repeat(3)}`);
  assert.deepEqual(stacked.rows, [`e${'\\u{301}\\u{308}'.repeat(3)}`]);
  // What is seen is printed as it is.
  const seen = 'naïve §4, (日本) "één" 😀 ~ é';
  assert.deepEqual((await printed(seen)).rows, [seen]);
});

test('tables command: spaces that nobody would count are codes, and no code is cut in two [SR-B11-09, LD-182]', async () => {
  assert.deepEqual((await printed(' a  b   c ')).rows, [
    '\\u{20}a \\u{20}b \\u{20}\\u{20}c\\u{20}',
  ]);
  // Whatever stands at the end of a row, moved on by one sign at a time.
  for (const piece of ['\\', '\n', ' b', '  ', '\u{e0001}', '日']) {
    for (const before of [53, 54, 55, 56, 57, 58, 59, 60]) {
      const { rows } = await printed(`${'a'.repeat(before)}${piece.repeat(4)}c`);
      for (const row of rows) {
        assert.ok(row.length <= 60);
        assert.match(row, /^(?:[^\\]|\\\\|\\u\{[0-9A-F]+\})+$/, 'a code is cut in two');
        assert.doesNotMatch(row, /^ | $| {2}/);
      }
    }
  }
  assert.deepEqual((await printed(`${'a'.repeat(60)}b`)).rows, ['a'.repeat(60), 'b']);
  assert.deepEqual((await printed(`${'a'.repeat(59)}\\`)).rows, ['a'.repeat(59), '\\\\']);
  assert.deepEqual((await printed(`${'a'.repeat(58)} bc`)).rows, [`${'a'.repeat(58)} b`, 'c']);
  assert.deepEqual((await printed(`${'a'.repeat(59)} b`)).rows, ['a'.repeat(59), '\\u{20}b']);
  // The longest there is, each sign a code of ten letters.
  const longest = await printed('\u{10ffff}'.repeat(1000));
  assert.equal(longest.rows.length, 167);
});

test('tables command: `show` prints no lines but those that the hash of the database is of [SR-B11-09, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.equal((await run(load, environment, holding(first))).code, 0);
  server.sql(
    database,
    `CREATE OR REPLACE FUNCTION platform.operator_table_version_hash(version uuid) RETURNS text
       LANGUAGE sql STABLE AS 'SELECT pg_catalog.repeat(''0'', 64)'`,
  );
  const { code, out } = await run(['show', '1'], environment);
  assert.deepEqual([code, out], [3, []]);
});

test('tables command: a failure ends with 3, and says no address and no text of the database [NFR-OPS, NFR-SEC-03, LD-182]', async () => {
  const database = await productDatabase(server);
  const right = releaseOf(1, accountB, hashOf(first));
  for (const words of [load, show, ['show', '1'], right]) {
    const word = words[0] ?? '';
    const at = (url: string): Promise<Answer> =>
      run(words, { [migrationAddress]: url }, holding(first));
    for (const login of ['rcm_application', 'rcm_emergency', undefined]) {
      assert.deepEqual(
        await at(server.url(database, login)),
        failed(3, `${word}: ${migrationAddress} must name the role rcm_migration`),
      );
    }
    assert.deepEqual(
      await at(`postgres://rcm_migration:${hidden}@127.0.0.1:1/rcm`),
      failed(
        3,
        `${word}: the database could not be reached: see that it runs and that the address is right`,
      ),
    );
    // A database that no migration has seen: the code of the error alone.
    const missing = word === 'release' ? '3F000' : '42P01';
    assert.deepEqual(
      await at(server.url(server.createDatabase(), 'rcm_migration')),
      failed(3, `${word}: the database answered with the error ${missing}: its own log says more`),
    );
  }
  assert.deepEqual(counts(database), [0, 0, 0]);
});

test('tables command: an input that never comes is not waited for without an end [NFR-OPS, LD-182]', async () => {
  const database = await productDatabase(server);
  const { ended } = started(load, { ...environmentOf(database), [timeLimit]: '1' });
  assert.deepEqual(
    await ended,
    failed(
      3,
      `load: stopped, because its 1 seconds are over (${timeLimit}): see what the database waits for, then run again`,
    ),
  );
});

test('tables command: an answer that cannot be written is a failure, and what was done stays [NFR-OPS, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const unwritten = failed(
    3,
    'shipped-tables: the answer could not be written: run `show` to see what is stored',
  );
  // Nobody reads the answer any more.
  const { child, ended } = started(load, environment);
  child.stdout.destroy();
  child.stdin.end(first);
  assert.deepEqual(await ended, unwritten);
  assert.deepEqual(counts(database), [1, 3, 33]);
  // Many lines are one failure. Where nothing can be told, the code still tells it.
  const shows = started(['show', '1'], environment);
  shows.child.stdout.destroy();
  assert.deepEqual(await shows.ended, unwritten);
  const alone = started(show, environment);
  alone.child.stdout.destroy();
  alone.child.stderr.destroy();
  assert.deepEqual(await alone.ended, failed(3));
  const refusal = started(['show', '2'], environment);
  refusal.child.stderr.destroy();
  assert.deepEqual(await refusal.ended, failed(1));

  // A device that is full.
  const full = openSync('/dev/full', 'w');
  try {
    const { status, stderr } = spawnSync(process.execPath, [entry, 'show'], {
      env: environment,
      encoding: 'utf8',
      stdio: ['ignore', full, 'pipe'],
      timeout: 60_000,
    });
    assert.deepEqual(searched(status, '', stderr), unwritten);
  } finally {
    closeSync(full);
  }
});

test('tables command: an input that cannot be read is told as such [NFR-OPS, LD-182]', async () => {
  const nowhere = { [migrationAddress]: 'postgres://rcm_migration@127.0.0.1:1/rcm' };
  const unread = failed(3, 'load: the standard input could not be read');
  const broken = new Readable({
    read() {
      this.destroy(new Error(`a disk of ${hidden}`));
    },
  });
  assert.deepEqual(await run(load, nowhere, broken), unread);
  // Open for writing alone.
  const closed = openSync('/dev/null', 'w');
  try {
    const { status, stdout, stderr } = spawnSync(process.execPath, [entry, ...load], {
      env: nowhere,
      encoding: 'utf8',
      stdio: [closed, 'pipe', 'pipe'],
      timeout: 60_000,
    });
    assert.deepEqual(searched(status, stdout, stderr), unread);
  } finally {
    closeSync(closed);
  }
});

test('tables command: `show` cannot write, whatever the functions of the database do [LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.equal((await run(load, environment, holding(first))).code, 0);
  const before = held(database);
  server.sql(
    database,
    `CREATE OR REPLACE FUNCTION platform.operator_table_version_hash(version uuid) RETURNS text
       LANGUAGE sql VOLATILE AS $$
         INSERT INTO platform.operator_table VALUES ('sample_list', 1, 'invented', 12, 'a test');
         SELECT 'invented' $$`,
  );
  assert.deepEqual(
    await run(['show', '1'], environment),
    failed(3, 'show: the database answered with the error 25006: its own log says more'),
  );
  assert.equal(held(database), before);
});

test('tables command: beside a run of the migrations it waits for half of its time [ADR-041, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  await besideRun(database, async () => {
    assert.deepEqual(
      await run(load, { ...environment, [timeLimit]: '3' }, holding(first)),
      failed(3, 'load: another run holds the database: wait until it has ended, then run again'),
    );
  });
  let waited: Promise<Answer> | undefined;
  await besideRun(database, async () => {
    waited = run(load, environment, holding(first));
    await comes(database, waitsForRun);
  });
  assert.deepEqual(await waited, loaded(1, hashOf(first)));
});

/** Makes every load rest after its days were written, and before its end. */
const resting = (seconds: number): string =>
  `CREATE FUNCTION platform.rests() RETURNS trigger LANGUAGE plpgsql AS
     'BEGIN PERFORM pg_catalog.pg_sleep(${String(seconds)}); RETURN NULL; END';
   CREATE TRIGGER rests AFTER INSERT ON platform.holiday_list_day
     EXECUTE FUNCTION platform.rests();
   GRANT EXECUTE ON FUNCTION platform.rests() TO rcm_owner_tables;`;
const isResting = "datname = current_database() AND wait_event = 'PgSleep'";
const rests = `EXISTS (SELECT FROM pg_stat_activity WHERE ${isResting})`;
const nobody = "NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'rcm_migration')";

test('tables command: a connection that is lost on the way stores nothing, and the next load works [ADR-049, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  server.sql(database, resting(45));
  const cut = run(load, environment, holding(first));
  await comes(database, rests);
  server.sql(database, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${isResting}`);
  const { code, out, err } = await cut;
  assert.deepEqual([code, out, err.length], [3, [], 1]);
  assert.deepEqual(counts(database), [0, 0, 0]);
  server.sql(database, 'DROP FUNCTION platform.rests() CASCADE');
  assert.deepEqual(await run(load, environment, holding(first)), loaded(1, hashOf(first)));
});

test('tables command: a load that does not end is ended with its connection [NFR-OPS, ADR-049, LD-182]', async () => {
  const database = await productDatabase(server);
  server.sql(database, resting(45));
  assert.deepEqual(
    await run(load, { ...environmentOf(database), [timeLimit]: '3' }, holding(first)),
    failed(
      3,
      `load: stopped, because its 3 seconds are over (${timeLimit}): see what the database waits for, then run again`,
    ),
  );
  // The database rests for longer than is waited here: it is the connection that is gone.
  await comes(database, nobody);
  assert.deepEqual(counts(database), [0, 0, 0]);
});

test('tables command: a stop signal ends it while it waits or works, and nothing is half written [ADR-049, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  // While it reads, while it waits for another run, and while it writes.
  const reads = started(load, environment);
  // More than a pipe holds: it is written when the program has begun to read.
  await new Promise((written) => reads.child.stdin.write(Buffer.alloc(1_000_000, ' '), written));
  reads.child.kill('SIGTERM');
  assert.deepEqual(await reads.ended, failed(143));

  await besideRun(database, async () => {
    const waits = started(load, environment, first);
    await comes(database, waitsForRun);
    waits.child.kill('SIGINT');
    assert.deepEqual(await waits.ended, failed(130));
  });
  await comes(database, nobody);

  server.sql(database, resting(2));
  const works = started(load, environment, first);
  await comes(database, rests);
  works.child.kill('SIGTERM');
  assert.deepEqual(await works.ended, failed(143));
  await comes(database, nobody);
  assert.deepEqual(counts(database), [0, 0, 0]);
});

test('tables command: of two releases at once one releases [ADR-049, LD-182]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.equal((await run(load, environment, holding(first))).code, 0);
  const answers = await Promise.all(
    [accountB, uuid('0c')].map((by) => run(releaseOf(1, by, hashOf(first)), environment)),
  );
  assert.deepEqual(
    answers.sort((one, other) => Number(one.code) - Number(other.code)),
    [done('released'), failed(1, 'release: not_draft')],
  );
});

test('tables command: a firm reads a list when it is released, and no draft [FR-B11-072, ADR-049, LD-182]', async (t) => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  server.sql(database, firmSql);
  const pooler = await productPooler(server);
  const db = openDatabase({
    connectionString: pooler.url(database, 'rcm_application'),
    tables: declared,
    connections: 1,
  });
  t.after(() => db.end());
  const asked = async (): Promise<(boolean | null)[]> => {
    const answer = await db.inScope(token, (tx) =>
      holidays(tx, ['2027-07-05', '2027-07-06'], '2027-06-30'),
    );
    assert.ok(answer.opened);
    return answer.value.map(({ isHoliday }) => isHoliday);
  };
  assert.deepEqual(await run(load, environment, holding(first)), loaded(1, hashOf(first)));
  assert.deepEqual(await asked(), [null, null]);
  const right = releaseOf(1, accountB, hashOf(first));
  assert.deepEqual(await run(right, environment), done('released'));
  assert.deepEqual(await asked(), [true, false]);
  // Nor does the next draft change the answer.
  const emptied = changed((file) => {
    file.manifest.version = 2;
    file.content.lists[0]?.days.splice(5, 1);
  });
  assert.deepEqual(await run(load, environment, holding(emptied)), loaded(2, hashOf(emptied)));
  assert.deepEqual(await asked(), [true, false]);
});
