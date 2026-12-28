import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { until } from './deployed.ts';
import { startServer } from './index.ts';
import { attempted, runToEnd, type Program } from './removal.ts';
import { asRole, asSuperuser, openSession, psqlOnce, type Session } from './session.ts';

const docker = process.env.CONTAINER_CLI ?? 'docker';
const folder = mkdtempSync(join(tmpdir(), 'rcm-session-'));
const heard = join(folder, 'heard');
/** The program of the containers, which writes down what it was asked, and its own number. */
const listening = join(folder, 'listening');
writeFileSync(listening, `#!/bin/sh\necho "$1 $$" >>'${heard}'\nexec ${docker} "$@"\n`, {
  mode: 0o755,
});
const server = startServer();
const { container } = server;
const sessions: Session[] = [];
after(() => {
  for (const session of sessions) session.end();
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

/** A session of its own on the server, and how often a program was started for it. */
function opened(limits?: { toStart: number; toAnswer: number }, cli = listening) {
  writeFileSync(heard, '');
  const programs = new Set<Program>();
  const session = openSession(cli, container, programs, limits);
  sessions.push(session);
  return {
    session,
    ask: (text: string, database = 'postgres'): string =>
      session.psql(asSuperuser(database), text).trim(),
    started: (): number => readFileSync(heard, 'utf8').split('\n').length - 1,
    /** The numbers of those programs, in the order of their start. */
    numbers: (): number[] =>
      Array.from(readFileSync(heard, 'utf8').matchAll(/ (\d+)$/gm), ([, number]) => Number(number)),
    kill: (): void => {
      for (const program of programs) program.kill('SIGKILL');
    },
  };
}

/** What a call returned or threw, in one line that says which. */
function outcome(call: () => string): string {
  try {
    return `returned: ${call()}`;
  } catch (error) {
    // The program that listens stands for the other one, and is named in its errors.
    return `threw: ${(error as Error).message.replace(listening, docker)}`;
  }
}

void describe('db: a held session answers as a program of its own does', () => {
  const { ask, session, started } = opened();
  const once = (text: string, database = 'postgres'): string =>
    psqlOnce(docker, container, asSuperuser(database), text).trim();

  before(() => {
    server.sql(
      'postgres',
      `CREATE TABLE public.kept (n integer, words text);
       INSERT INTO public.kept VALUES (1, 'one'), (2, NULL), (3, '');
       CREATE ROLE sample LOGIN; GRANT SELECT ON public.kept TO sample;`,
    );
  });

  const open = 'SELECT n FROM public.kept ORDER BY n';
  const texts: Record<string, string> = {
    'one row': 'SELECT 1',
    'one row, with its end': 'SELECT 1;',
    'several statements': 'SELECT 1; SELECT 2; SELECT 3;',
    'several rows and columns': 'SELECT n, words, n + 1 FROM public.kept ORDER BY n;',
    'several results of one line': `SELECT 'a' \\; SELECT 'b';`,
    'no rows': 'SELECT n FROM public.kept WHERE n > 10;',
    'no columns': 'SELECT FROM public.kept;',
    'no result': 'CREATE TEMPORARY TABLE gone (); DROP TABLE gone;',
    'null and empty': `SELECT NULL, '', 'x', NULL;`,
    booleans: 'SELECT true, false;',
    arrays: `SELECT ARRAY[1, NULL, 3], ARRAY['a b', 'c,d', ''];`,
    json: `SELECT '{"a": [1, "x|y"]}'::json, '{"b": null}'::jsonb;`,
    bytea: `SELECT decode('00ff7c0a', 'hex');`,
    'text with line ends': `SELECT E'first\\nsecond\\r\\nthird\\tend', 'after';`,
    'a bar in a value': `SELECT 'a|b', 'c';`,
    'space around the answer': `SELECT E'\\n  x  \\n\\n';`,
    'letters of other alphabets': `SELECT 'Zürich, Ελλάδα, 東京, 🙂';`,
    'numbers and times': `SELECT 1.50::numeric, 'NaN'::float8, '2024-02-29'::date, interval '1 day';`,
    'a notice': `DO $$ BEGIN RAISE NOTICE 'told'; END $$; SELECT 1;`,
    'a warning': `DO $$ BEGIN RAISE WARNING 'told'; END $$; SELECT 1;`,
    'a warning of the server': 'COMMIT; SELECT 1;',
    'a warning before an error': `DO $$ BEGIN RAISE WARNING 'told'; END $$; SELECT 1 / 0;`,
    'an error first': 'SELECT 1 / 0; SELECT 1;',
    'an error in the middle': 'SELECT 1; SELECT 1 / 0; SELECT 2;',
    'an error last': 'SELECT 1;\nSELECT 2;\n\nSELECT nothing_there;',
    'an error with a detail and a hint': `DO $$ BEGIN
       RAISE EXCEPTION 'refused' USING ERRCODE = '42501', DETAIL = 'why', HINT = 'what'; END $$;`,
    'an error within a function': `DO $$ BEGIN PERFORM 1; PERFORM 1 / 0; END $$;`,
    'a syntax error': 'SELECT 1;\nSELEC 2;',
    'a syntax error on a later line': 'SELECT 1,\n  2,\n  FROM FROM;',
    'a missing table': 'SELECT * FROM public.not_there;',
    'a role': 'SET ROLE sample; SELECT current_user, session_user;',
    'a refused role': 'SET ROLE sample; DELETE FROM public.kept;',
    'an open transaction': 'BEGIN; DELETE FROM public.kept;',
    'what the open transaction left': open,
    'a transaction that failed': 'BEGIN; DELETE FROM public.kept; SELECT 1 / 0; COMMIT;',
    'what the failed transaction left': open,
    'a rollback': 'BEGIN; DELETE FROM public.kept; ROLLBACK; SELECT count(*) FROM public.kept;',
    'a returning': 'UPDATE public.kept SET n = n WHERE n < 3 RETURNING n;',
    'an explain': 'EXPLAIN (COSTS OFF) SELECT 1;',
    'a show': 'SHOW search_path; SHOW client_encoding; SHOW application_name;',
    'a copy out': 'COPY (SELECT n, words FROM public.kept ORDER BY n) TO STDOUT; SELECT 4;',
    'a copy in with its rows': `CREATE TEMPORARY TABLE taken (n integer);
COPY taken FROM STDIN;
1
2
\\.
SELECT count(*) FROM taken;`,
    'a copy in with rows and no end': `CREATE TEMPORARY TABLE taken (n integer);
COPY taken FROM STDIN;
1
2`,
    'a copy in without rows': `CREATE TEMPORARY TABLE taken (n integer); COPY taken FROM STDIN;`,
    'a statement without its end': 'SELECT 1; SELECT 2,',
    'a quote without its end': `SELECT 1; SELECT 'open`,
    'a quoted name without its end': `SELECT 1; SELECT "open`,
    'a dollar quote without its end': 'SELECT 1; SELECT $body$ open; SELECT 2;',
    'a comment without its end': 'SELECT 1; /* open; SELECT 2;',
    'a parenthesis without its end': 'SELECT 1; SELECT (2; SELECT 3;',
    'a comment last, on the same line': 'SELECT 1; SELECT 2 -- the end',
    'a comment only': '-- nothing',
    'an empty text': '',
    'blank lines': '\n \n\t\n',
    'ends only': ';;;',
    'a carriage return': 'SELECT 1;\r\nSELECT 2;\r\n',
    'a zero byte': 'SELECT 1;\u0000SELECT 2;',
    'a value from a variable': 'SELECT :missing;',
    'what is printed by a command': `\\echo told\nSELECT 1;`,
    'a command that ends the program': `SELECT 1;\n\\q\nSELECT 2;`,
    'a command that connects': `\\connect template1\nSELECT current_database();`,
    'a command that connects to nothing': `\\connect not_there\nSELECT 1;`,
    'a command that is not there': `SELECT 1;\n\\nothing_there\nSELECT 2;`,
    'a command that asks a condition': `\\if false\nSELECT 1;\n\\else\nSELECT 2;\n\\endif`,
    'a condition without its end': `\\if true\nSELECT 1;`,
    'a command that runs what it reads': `SELECT 'SELECT 5' \\gexec`,
    'a command that sets': `SELECT 7 AS seven \\gset\nSELECT :seven;`,
    'a command that copies': `\\copy public.kept TO STDOUT`,
    'a command of the shell': `\\! echo from the shell; echo and this >&2; exit 3\nSELECT 1;`,
    'a command that includes nothing': `\\i /not/there`,
    'a command that goes on after errors': `\\set ON_ERROR_STOP 0\nSELECT 1 / 0;\nSELECT 2;`,
    'an output that does not end its line': `\\pset recordsep_zero on\nSELECT n FROM public.kept;`,
    'the end of its own connection':
      'SELECT 1; SELECT pg_terminate_backend(pg_backend_pid()); SELECT 2;',
    'the end of its own program': `SELECT 1;\n\\! kill -9 $PPID\nSELECT 2;`,
    'a wait': 'SELECT 1 FROM pg_sleep(1.2);',
    'a text of a megabyte': `SELECT length('${'x'.repeat(2 ** 20)}');`,
    'an answer of five megabytes': `SELECT repeat('0123456789', 100) FROM generate_series(1, 5000);`,
  };
  for (const [name, text] of Object.entries(texts)) {
    test(name, () => {
      const expected = outcome(() => once(text));
      assert.equal(
        outcome(() => ask(text)),
        expected,
      );
    });
  }

  test('a database that is not there, and one with an odd name', () => {
    for (const database of ['not_there', "it's", 'two words', '$HOME `id`', 'a\nb', '']) {
      assert.equal(
        outcome(() => ask('SELECT current_database()', database)),
        outcome(() => once('SELECT current_database()', database)),
        database,
      );
    }
  });

  test('a script goes on after a refusal, and one of nobody is refused', () => {
    for (const role of ['sample', 'nobody_at_all']) {
      const options = asRole('postgres', role);
      const text = `SELECT current_user;\nDELETE FROM public.kept;\n\\echo :SQLSTATE\n${open};`;
      assert.equal(
        outcome(() => session.psql(options, text)),
        outcome(() => psqlOnce(docker, container, options, text)),
      );
    }
  });

  test('and it was one program for all of them', () => {
    // The database whose name holds a line end is asked by a program of its own.
    assert.equal(started(), 2);
  });
});

test('db: nothing of one call reaches the next, and the answers are these', () => {
  const { ask } = opened();
  assert.equal(
    ask(`SET search_path = pg_catalog; SET ROLE sample; SHOW search_path;`),
    'pg_catalog',
  );
  assert.equal(ask('SHOW search_path; SELECT current_user;'), '"$user", public\npostgres');
  assert.equal(ask('CREATE TEMPORARY TABLE mine (); PREPARE one AS SELECT 1; EXECUTE one;'), '1');
  assert.throws(() => ask('EXECUTE one'), /ERROR: {2}prepared statement "one" does not exist/);
  assert.equal(ask(`SELECT to_regclass('mine') IS NULL`), 't');
  assert.equal(ask(`BEGIN; CREATE TABLE public.never (); SELECT pg_advisory_lock(5) IS NULL`), 'f');
  assert.equal(ask(`SELECT to_regclass('public.never') IS NULL`), 't');
  assert.equal(ask('SELECT pg_try_advisory_lock(5)'), 't');
});

test('db: a call after one that failed has its own answer', () => {
  const { ask, started } = opened();
  for (const wrong of ['SELECT 1 / 0', "SELECT 'open", 'COPY public.kept FROM STDIN;\nx']) {
    assert.throws(() => ask(wrong), /^Error: \S+ exec failed: ERROR: /);
    assert.equal(ask('SELECT 6 * 7'), '42');
  }
  assert.equal(started(), 1);
});

test('db: an error early in a long text is named, though the rest of the text is not read', () => {
  const { ask, started } = opened();
  const text = `SELECT 1 / 0;\n${'SELECT 1;\n'.repeat(2 ** 17)}`;
  const once = (): string => psqlOnce(docker, container, asSuperuser('postgres'), text);
  assert.throws(once, /^Error: \S+ exec failed: ERROR: {2}division by zero$/);
  assert.throws(() => ask(text), /exec failed: ERROR: {2}division by zero$/);
  assert.equal(ask('SELECT 3'), '3');
  assert.equal(started(), 1);
});

test('db: a database that is dropped between two calls is refused by its name', () => {
  const { ask } = opened();
  ask('CREATE DATABASE dropped');
  assert.equal(ask('SELECT current_database()', 'dropped'), 'dropped');
  ask('DROP DATABASE dropped');
  assert.throws(() => ask('SELECT 1', 'dropped'), /database "dropped" does not exist/);
});

test('db: ten sessions of one process each answer their own calls', () => {
  const all = Array.from({ length: 10 }, () => opened());
  for (const round of [1, 2]) {
    all.forEach(({ ask }, at) => {
      assert.equal(ask(`SELECT ${String(round * 100 + at)}`), String(round * 100 + at));
    });
  }
});

test('db: a session has its limit while a test has stopped the time of day', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { ask } = opened({ toStart: 60, toAnswer: 1 });
  assert.equal(ask('SELECT 1'), '1');
  assert.throws(() => ask('SELECT pg_sleep(4)'), /did not end within 1 s/);
});

test('db: a session that ended between two calls runs the next text once, with one more program', () => {
  const { ask, kill, started } = opened();
  ask('CREATE TABLE public.runs (n integer)');
  kill();
  ask('INSERT INTO public.runs VALUES (1)');
  assert.equal(ask('SELECT count(*) FROM public.runs'), '1');
  assert.equal(ask('SELECT 9'), '9');
  // The held one, the one for the call that found it gone, and the next held one.
  assert.equal(started(), 3);
});

test('db: a session that dies while a text runs is an error, and the text is not run again', () => {
  const { ask, started } = opened();
  ask('CREATE TABLE public.cut (n integer)');
  // The parent of psql is the held program.
  const cut = `INSERT INTO public.cut VALUES (1);
\\! kill -9 $(cut -d ' ' -f 4 /proc/$PPID/stat)
SELECT pg_sleep(1);`;
  assert.throws(() => ask(cut), /^Error: \S+ exec was cut off$/);
  assert.equal(started(), 1);
  assert.equal(ask('SELECT count(*) FROM public.cut'), '1');
  assert.equal(started(), 2);
});

test('db: a call that does not end in its time names its text, and the next one works', () => {
  const { ask, numbers, started } = opened({ toStart: 60, toAnswer: 1 });
  const text = `SELECT 'slow', pg_sleep(4) /* ${'x'.repeat(100)} */`;
  const began = Date.now();
  assert.throws(
    () => ask(text),
    (error: Error) => {
      assert.match(error.message, /did not end within 1 s, and was ended by force: SELECT 'slow'/);
      assert.ok(error.message.endsWith(text.slice(0, 80)), error.message);
      return true;
    },
  );
  assert.ok(Date.now() - began < 4000, 'it waited for the whole text');
  const [first = 0] = numbers();
  assert.ok(first > 0);
  assert.throws(() => process.kill(first, 0), /ESRCH/, 'its program still runs');
  assert.equal(ask('SELECT 5'), '5');
  assert.equal(started(), 2);
});

test('db: a session that does not start in its time leaves the call to a program of its own', () => {
  const slow = join(folder, 'slow');
  writeFileSync(
    slow,
    `#!/bin/sh\necho "$1" >>'${heard}'\ncase "$*" in *' sh -c '*) exec sleep 30 ;; esac\nexec ${docker} "$@"\n`,
    { mode: 0o755 },
  );
  const { ask, started } = opened({ toStart: 1, toAnswer: 300 }, slow);
  assert.equal(ask('SELECT 8'), '8');
  assert.equal(started(), 2);
});

test('db: a text that was given and never told to run does not run', async () => {
  server.sql('postgres', 'CREATE TABLE public.untold (n integer)');
  const over = join(folder, 'over');
  const unheard = join(folder, 'unheard');
  // The held program gets the whole text, and what it says is lost: the call gives it up, and
  // its input ends. A program of its own for the call is refused, so no row comes from that.
  writeFileSync(
    unheard,
    `#!/bin/sh
case "$*" in *' sh -c '*) ;; *) exit 1 ;; esac
exec 3<&0
{ ${docker} "$@" <&3; echo over >'${over}'; } >/dev/null 2>&1 &
exec sleep 30 3<&- </dev/null`,
    { mode: 0o755 },
  );
  const { ask } = opened({ toStart: 2, toAnswer: 300 }, unheard);
  assert.throws(() => ask('INSERT INTO public.untold VALUES (1)'), / exec failed: $/);
  await until('the held program ends', 30, () => existsSync(over));
  assert.equal(server.sql('postgres', 'SELECT count(*) FROM public.untold'), '0');
});

/** A program that says the text lies ready, and then this. */
function answering(name: string, script: string): string {
  const path = join(folder, name);
  const text = `#!/bin/sh
read -r marker rest
echo "$marker ready"
read -r run
echo "$marker" >&2
echo 1
${script}
exec sleep 5`;
  writeFileSync(path, text, { mode: 0o755 });
  return path;
}

test('db: an answer without the marker of its call is an error', () => {
  for (const [name, last] of [
    ['of-another-call', '2-0123456789abcdef 0'],
    ['of-no-form', '$marker 0 and more'],
    ['cut', '$marker'],
  ] as const) {
    const { ask } = opened({ toStart: 60, toAnswer: 1 }, answering(name, `echo "${last}"`));
    assert.throws(() => ask(''), /did not end within 1 s/, name);
  }
});

test('db: a marker that comes in two pieces ends the answer', () => {
  const pieces = 'head=${marker%????}; printf %s "$head"; sleep 0.3; echo "${marker#"$head"} 0"';
  const { ask } = opened({ toStart: 60, toAnswer: 10 }, answering('in-pieces', pieces));
  assert.equal(ask(''), '1');
});

/** Longer than what waits unread between two programs: a write to one that has gone fails. */
const long = `SELECT 1; -- ${'x'.repeat(2 ** 20)}`;

test('db: a long text for a container that is not there is refused with the reason', () => {
  const session = openSession(docker, 'rcm-test-not-there', new Set());
  sessions.push(session);
  assert.throws(
    () => session.psql(asSuperuser('postgres'), long),
    /exec failed: Error.*No such container: rcm-test-not-there$/,
  );
});

test('db: a held program that takes no text leaves the call to a program of its own', () => {
  const deaf = join(folder, 'deaf');
  const script = `#!/bin/sh
echo "$1 $$" >>'${heard}'
case "$*" in *' sh -c '*) exec 0<&-; sleep 0.5; exit 1 ;; esac
exec ${docker} "$@"
`;
  writeFileSync(deaf, script, { mode: 0o755 });
  const { ask, started } = opened(undefined, deaf);
  assert.equal(ask(long), '1');
  assert.equal(started(), 2);
});

test('db: a held program that is gone when the text is told to run is an error, and no other runs it', () => {
  const gone = join(folder, 'gone');
  // It closes its input before it says that the text lies ready, so the next write to it fails.
  const script = `#!/bin/sh
echo "$1 $$" >>'${heard}'
read -r marker rest
exec 0<&-
echo "$marker ready"
sleep 0.5
exit 1
`;
  writeFileSync(gone, script, { mode: 0o755 });
  const { ask, started } = opened({ toStart: 60, toAnswer: 10 }, gone);
  assert.throws(() => ask(''), /^Error: \S+ exec was cut off$/);
  assert.equal(started(), 1);
});

test('db: what a text can print does not end its answer', () => {
  const { ask } = opened();
  const likely = '1-00000000000000000000000000000000 0';
  const printed = ask(`SELECT '${likely}'; SELECT 'after';`);
  assert.equal(printed, `${likely}\nafter`);
});

test('db: after its end a session leaves each call to a program of its own', () => {
  const { ask, session, started } = opened();
  assert.equal(ask('SELECT 1'), '1');
  const began = performance.now();
  session.end();
  session.end();
  assert.ok(performance.now() - began < 5000, 'it waited for a program that was not ended');
  assert.equal(ask('SELECT 2'), '2');
  assert.equal(ask('SELECT 3'), '3');
  assert.equal(started(), 3);
});

test('db: a server whose container is gone or stopped says so as before', () => {
  const removed = startServer();
  removed.sql('postgres', 'SELECT 1');
  attempted(docker, ['rm', '--force', '--volumes', removed.container]);
  const asBefore = outcome(() =>
    psqlOnce(docker, removed.container, asSuperuser('postgres'), 'SELECT 1'),
  );
  assert.match(asBefore, /No such container/);
  assert.equal(
    outcome(() => removed.sql('postgres', 'SELECT 1')),
    asBefore,
  );
  removed.stop();
  assert.equal(
    outcome(() => removed.sql('postgres', 'SELECT 1')),
    asBefore,
  );
  assert.throws(() => {
    removed.stop();
  }, /was not started by this run/);

  // One that was never asked has nothing to end, and starts nothing for it.
  const { session, started } = opened();
  session.end();
  assert.equal(started(), 0);
});

test('db: a process that asked its server ends by itself and leaves nothing', () => {
  for (const [how, expected] of [
    ['end', 0],
    ['signal', 1],
  ] as const) {
    const names = join(folder, how);
    const script = join(import.meta.dirname, 'test-support/uses-sql.ts');
    const { status, stderr } = runToEnd(process.execPath, [script, how, names], {}, 120);
    assert.equal(status, expected, `${how}: ${stderr}`);
    assert.equal(stderr, '', how);
    const running = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    const all = attempted(docker, ['ps', '--all', '--format={{.Names}}']).stdout;
    const name = readFileSync(names, 'utf8');
    assert.match(name, /^rcm-test-[0-9a-f]{12}$/);
    assert.ok(!running.includes(name), `${how}: a program of ${name} still runs`);
    assert.ok(!all.includes(name), `${how}: ${name} is still there`);
  }
});

test('db: 100 calls take less than a third of the time that a program for each takes', (t) => {
  const { ask } = opened();
  /** In milliseconds, for one call of these. */
  const time = (calls: number, call: () => string): number => {
    const began = performance.now();
    for (let made = 0; made < calls; made += 1) assert.equal(call(), '1');
    return (performance.now() - began) / calls;
  };
  const once = (): string =>
    psqlOnce(docker, container, asSuperuser('postgres'), 'SELECT 1').trim();
  // Fewer of the slow ones, half before and half after: the test costs what it is there to save.
  const before = time(10, once);
  const held = time(100, () => ask('SELECT 1'));
  const alone = (before + time(10, once)) / 2;
  const said = `${held.toFixed(1)} ms a call against ${alone.toFixed(1)} ms`;
  t.diagnostic(said);
  assert.ok(held < alone / 3, said);
});
