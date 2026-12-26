import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  connect,
  createServer,
  type AddressInfo,
  type Server as Listener,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import { run, type RunOptions } from './command-run.ts';
import { migrationsFolder } from './files.ts';
import { runLock } from './migrate.ts';
import { monthsFrom } from './months.ts';
import { connected } from './test-support/client.ts';

const server = startServer();
after(() => {
  server.stop();
});

const superuserAddress = 'RCM_DATABASE_SUPERUSER_URL';
const migrationAddress = 'RCM_DATABASE_MIGRATION_URL';
const bootstrapFile = join(import.meta.dirname, '../bootstrap.sql');
const files = readdirSync(migrationsFolder)
  .filter((name) => name.endsWith('.sql'))
  .sort();

interface Answer {
  code: number | null;
  out: string[];
  err: string[];
}

const lines = (text: string): string[] => {
  assert.ok(text === '' || text.endsWith('\n'), 'the last line is not ended');
  return text.split('\n').slice(0, -1);
};

const host = new URL(server.url('any'));
/** Stands where a password stands. Made at each run, so that no such value is in a file. */
const hidden = `kept${randomBytes(9).toString('hex')}`;

/** Every case goes through here, so the whole output of every case is searched. */
function searched(code: number | null, out: string, err: string): Answer {
  const all = `${out}${err}`;
  for (const told of [/postgres(?:ql)?:/i, /127\.0\.0\.1|localhost/, /@/, new RegExp(hidden)]) {
    assert.doesNotMatch(all, told);
  }
  assert.doesNotMatch(all, new RegExp(`\\b${host.port}\\b`));
  return { code, out: lines(out), err: lines(err) };
}

async function command(
  words: string[],
  environment: Record<string, string | undefined>,
  options?: RunOptions,
): Promise<Answer> {
  let [out, err] = ['', ''];
  const output = {
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: (text: string) => (err += text) },
  };
  return searched(await run(words, environment, output, options), out, err);
}

/** The same command as a process of its own, with these variables and no other. */
async function asProcess(words: string[], environment: Record<string, string>): Promise<Answer> {
  const entry = join(import.meta.dirname, 'command.ts');
  const child = spawn(process.execPath, [entry, ...words], { env: environment });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  await once(child, 'close');
  return searched(child.exitCode, out, err);
}

const addresses = (database: string) => ({
  [superuserAddress]: server.url(database),
  [migrationAddress]: server.url(database, 'rcm_migration'),
});

const done = (...out: string[]): Answer => ({ code: 0, out, err: [] });
const failed = (code: number, ...err: string[]): Answer => ({ code, out: [], err });

const applied = files.map((name) => `migrate: applied ${name}`);
const usage = failed(2, 'db: give one word: roles, migrate or check');
const notAnAddress = (word: string, variable: string): Answer =>
  failed(
    2,
    `${word}: ${variable} must hold the address of the database, with a role and a database in it`,
  );
const answered = (word: string, code: string): Answer =>
  failed(3, `${word}: the database answered with the error ${code}: its own log says more`);
const notReached = (word: string): Answer =>
  failed(
    3,
    `${word}: the database could not be reached: see that it runs and that the address is right`,
  );

const stoppedEarly = (word: string): Answer =>
  failed(
    3,
    `${word}: stopped before its end, and not by an answer of the database: see that it runs, then run \`check\`, which names what is wrong there`,
  );

/** A database with the roles and every migration, made by the command itself. */
async function released(): Promise<{ database: string; environment: Record<string, string> }> {
  const database = server.createDatabase();
  const environment = addresses(database);
  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.deepEqual(await command(['migrate'], environment), done(...applied));
  return { database, environment };
}

function scratch(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'command-'));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}

const copyOfMigrations = (t: TestContext): string => {
  const folder = scratch(t);
  cpSync(migrationsFolder, folder, { recursive: true });
  return folder;
};

/** A listener on a free port of this computer, and an address that leads to it. */
async function listening(onSocket: (socket: Socket) => void): Promise<[Listener, string]> {
  const listener = createServer(onSocket).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  const address = new URL(server.url('any', 'rcm_migration'));
  address.port = String(port);
  return [listener, address.href];
}

// First in the file: the roles belong to the whole server, and here they are not made yet.
test('command: migrate applies what is not applied, and says what it did [ADR-041]', async () => {
  const database = server.createDatabase();
  const environment = addresses(database);
  assert.deepEqual(await command(['migrate'], environment), answered('migrate', '28000'));

  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.deepEqual(await command(['migrate'], environment), done(...applied));
  assert.deepEqual(await command(['check'], environment), done('check: no difference'));

  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.deepEqual(await command(['migrate'], environment), done('migrate: nothing to apply'));
  assert.deepEqual(await command(['check'], environment), done('check: no difference'));
});

test('command: migrate runs as the migration login and as no other role [ADR-041]', async () => {
  const database = server.createDatabase();
  const environment = addresses(database);
  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));

  const refused = failed(2, `migrate: ${migrationAddress} must name the role rcm_migration`);
  const recorded = (): string =>
    server.sql(database, 'SELECT count(*) FROM platform.schema_migration');
  const superuser = server.url(database);
  for (const address of [
    superuser,
    // A superuser that stands in for the migration login is still one, and a migration
    // login that stands in for an owner is not itself.
    `${superuser}?options=-c%20role=rcm_migration`,
    `${server.url(database, 'rcm_migration')}?options=-c%20role=rcm_owner_tables`,
  ]) {
    const answer = await command(['migrate'], { ...environment, [migrationAddress]: address });
    assert.deepEqual(answer, refused);
    assert.equal(recorded(), '0');
  }
  assert.deepEqual(await command(['migrate'], environment), done(...applied));
  assert.equal(recorded(), String(files.length));
});

test('command: migrate refuses a changed file and a file that breaks a rule [ADR-041]', async (t) => {
  const { environment } = await released();
  const folder = copyOfMigrations(t);
  const [first = ''] = files;
  appendFileSync(join(folder, first), '\n');
  assert.deepEqual(
    await command(['migrate'], environment, { folder }),
    failed(
      1,
      `migrate: ${first}:1 changed: this file was applied and has changed since: restore it and write a new migration`,
    ),
  );

  copyFileSync(join(migrationsFolder, first), join(folder, first));
  const late = ['99990101000000_one.sql', '99990101000001_two.sql'];
  for (const name of late) {
    writeFileSync(
      join(folder, name),
      '-- migrate:up\nCREATE TABLE platform.late (id integer);\n-- migrate:down\n',
    );
  }
  const { code, out, err } = await command(['migrate'], environment, { folder });
  assert.deepEqual([code, out], [1, []]);
  assert.deepEqual(
    err.map((line) => line.split(' ').slice(0, 3).join(' ')),
    late.map((name) => `migrate: ${name}:1 owner:`),
  );
});

test('command: a second migrate beside a running one ends with its own code [ADR-041]', async () => {
  const { database, environment } = await released();
  await connected(server.url(database), async (other) => {
    await other.query('SELECT pg_advisory_lock($1)', [runLock]);
    assert.deepEqual(
      await command(['migrate'], environment, { waitForRunMs: 1 }),
      failed(4, 'migrate: another run holds the database: wait until it has ended, then run again'),
    );
  });
  assert.deepEqual(await command(['migrate'], environment), done('migrate: nothing to apply'));
});

test('command: roles makes the roles as declared, any number of times [ADR-003]', async () => {
  const { database, environment } = await released();
  const roles = (): string =>
    server.sql(
      database,
      `SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolinherit, r.rolconnlimit, s.setconfig,
              ARRAY(SELECT m.roleid::regrole::text FROM pg_auth_members m
                     WHERE m.member = r.oid ORDER BY 1)
         FROM pg_roles r LEFT JOIN pg_db_role_setting s ON s.setrole = r.oid
        WHERE r.rolname LIKE 'rcm%' ORDER BY 1`,
    );
  const before = roles();
  assert.equal(before.split('\n').length, 6);
  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.equal(roles(), before);

  server.sql(database, 'ALTER ROLE rcm_application CONNECTION LIMIT 7');
  assert.notEqual(roles(), before);
  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.equal(roles(), before);
});

test('command: roles is refused to a role that is not a superuser, and from a stale file [ADR-003]', async (t) => {
  const database = server.createDatabase();
  const environment = addresses(database);
  const isUntouched = (): void => {
    assert.equal(server.sql(database, "SELECT to_regnamespace('platform') IS NULL"), 't');
  };
  assert.deepEqual(
    await command(['roles'], {
      ...environment,
      [superuserAddress]: server.url(database, 'rcm_migration'),
    }),
    failed(2, `roles: ${superuserAddress} must name a superuser`),
  );
  isUntouched();

  const stale = failed(
    1,
    'roles: bootstrap.sql is not what roles.ts gives: run `node packages/schema/src/write-bootstrap.ts`',
  );
  const copy = join(scratch(t), 'bootstrap.sql');
  assert.deepEqual(await command(['roles'], environment, { bootstrapFile: copy }), stale);
  isUntouched();
  writeFileSync(copy, `${readFileSync(bootstrapFile, 'utf8')}\n`);
  assert.deepEqual(await command(['roles'], environment, { bootstrapFile: copy }), stale);
  isUntouched();
  copyFileSync(bootstrapFile, copy);
  assert.deepEqual(
    await command(['roles'], environment, { bootstrapFile: copy }),
    done('roles: applied'),
  );
});

test('command: check fails when the database differs from the declarations [ADR-041]', async () => {
  const { database, environment } = await released();
  const sql = (text: string): string => server.sql(database, text);
  const check = (): Promise<Answer> => command(['check'], environment);
  const same = done('check: no difference');
  assert.deepEqual(await check(), same);

  const right = 'check: platform.request_key: rcm_emergency INSERT is held and not declared';
  sql('GRANT INSERT ON platform.request_key TO rcm_emergency');
  assert.deepEqual(await check(), failed(1, right));

  // Two at once, one from each comparison: sorted, and not in the order they were found.
  const limit = 'check: rcm_application: lock_timeout is 5000, declared 300';
  sql('ALTER ROLE rcm_application SET lock_timeout = 5000');
  assert.deepEqual(await check(), failed(1, right, limit));
  sql('REVOKE INSERT ON platform.request_key FROM rcm_emergency');
  assert.deepEqual(await check(), failed(1, limit));
  assert.deepEqual(await command(['roles'], environment), done('roles: applied'));
  assert.deepEqual(await check(), same);

  const [month] = monthsFrom(new Date(), 0);
  sql(`DROP TABLE audit.event_record_${month?.label ?? ''}`);
  assert.deepEqual(
    await check(),
    failed(1, 'check: audit.event_record: the current month has no table'),
  );
  assert.deepEqual(await command(['migrate'], environment), done('migrate: nothing to apply'));
  assert.deepEqual(await check(), same);

  const body = sql(
    "SELECT pg_get_functiondef('platform.uuid7_floor(timestamp with time zone)'::regprocedure)",
  );
  const other = body.replace('(1000)::numeric', '(1001)::numeric');
  assert.notEqual(other, body);
  sql(other);
  assert.deepEqual(
    await check(),
    failed(
      1,
      'check: platform.uuid7_floor(timestamp with time zone): its definition is not the one in function-bodies.json',
    ),
  );
  sql(body);
  assert.deepEqual(await check(), same);
});

test('command: check changes nothing in the database it checks [ADR-041]', async () => {
  const { database, environment } = await released();
  const schema = (): string =>
    server.dumpSchema(database).replaceAll(/^\\(?:un)?restrict .*\n/gm, '');
  const before = schema();
  server.sql(database, `ALTER DATABASE ${database} SET log_statement = 'all'`);
  server.sql(database, "SELECT 'the check begins'");
  assert.deepEqual(await command(['check'], environment), done('check: no difference'));
  server.sql(database, "SELECT 'the check has ended'");
  assert.equal(schema(), before);

  // What the server itself wrote down, by connection.
  const statements = new Map<string, string[]>();
  const log = await logBetween('the check begins', 'the check has ended');
  for (const entry of log.split(/^(?=\d{4}-\d\d-\d\d )/m)) {
    const [, process, text] =
      /\[(\d+)\] LOG: {2}(?:statement|execute [^:]+): (.*)/s.exec(entry) ?? [];
    if (process === undefined || text === undefined) continue;
    statements.set(process, [...(statements.get(process) ?? []), text.trim()]);
  }
  // A connection of one statement is the mark at the end.
  const sent = [...statements.values()].filter((all) => all.length > 1);
  assert.equal(sent.length, 2, 'one connection for each comparison');
  const [ofRoles = [], ofCatalogue = []] = sent;
  assert.equal(ofRoles[0], 'BEGIN TRANSACTION READ ONLY');
  for (const text of ofRoles.slice(1)) assert.match(text, /^SELECT\s/);

  // The comparison of policies makes empty copies of the tables, and takes them back.
  let isOpen = false;
  for (const text of ofCatalogue) {
    if (text === 'BEGIN') isOpen = true;
    else if (text === 'ROLLBACK') isOpen = false;
    else if (isOpen) assert.doesNotMatch(text, /^(?:COMMIT|END|PREPARE)\b/i);
    else assert.match(text, /^SELECT\s/);
  }
  assert.equal(isOpen, false);
});

/** What the server logged between two marks. Its log reaches the container a moment later. */
async function logBetween(begin: string, end: string): Promise<string> {
  const cli = process.env.CONTAINER_CLI ?? 'docker';
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { stderr } = spawnSync(cli, ['logs', server.container], { encoding: 'utf8' });
    const [, rest = ''] = stderr.split(`SELECT '${begin}'`);
    const [between, ...more] = rest.split(`SELECT '${end}'`);
    if (between !== undefined && more.length > 0) return between;
    await pause(100);
  }
  throw new Error('the server did not log the statements of the check');
}

test('command: each failure has its exit code and one line that says what to do [ADR-041]', async (t) => {
  const { database, environment } = await released();

  for (const words of [[], [''], ['up'], ['toString'], ['roles', 'migrate'], ['check', '']]) {
    assert.deepEqual(await command(words, environment), usage);
  }

  const [closed, address] = await listening(() => undefined);
  closed.close();
  await once(closed, 'close');
  const nowhere = { [superuserAddress]: address, [migrationAddress]: address };
  const elsewhere = addresses('not_there');
  for (const word of ['roles', 'migrate', 'check']) {
    assert.deepEqual(await command([word], nowhere), notReached(word));
    assert.deepEqual(await command([word], elsewhere), answered(word, '3D000'));
  }

  // One that takes the call and never says a word.
  const sockets: Socket[] = [];
  const [silent, silentAddress] = await listening((socket) => {
    sockets.push(socket);
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    silent.close();
  });
  assert.deepEqual(
    await command(['check'], { [superuserAddress]: silentAddress }, { connectWithinMs: 200 }),
    notReached('check'),
  );

  // A statement that fails inside a migration: its code, and none of its words.
  const folder = copyOfMigrations(t);
  writeFileSync(
    join(folder, '99990101000000_fails.sql'),
    '-- owner: rcm_owner_tables\n-- migrate:up\nCREATE TABLE platform.request_key (id integer);\n-- migrate:down\n',
  );
  assert.deepEqual(
    await command(['migrate'], environment, { folder }),
    answered('migrate', '42P07'),
  );
  assert.equal(
    server.sql(database, 'SELECT count(*) FROM platform.schema_migration'),
    String(files.length),
  );

  // What is neither an answer of the database nor a refusal of ours has a line of its own.
  assert.deepEqual(
    await command(['migrate'], environment, { folder: join(folder, 'none') }),
    stoppedEarly('migrate'),
  );
});

test('command: a connection that is cut in the middle of a check ends it with the code of the database [ADR-041]', async (t) => {
  const { database } = await released();
  for (const [from, cutAt] of [
    ['the roles', 'pg_catalog.pg_authid r'],
    ['the catalogue', 'CREATE SCHEMA rcm_compare'],
  ] as const) {
    // Between the command and the server: it passes everything on until that statement.
    let isCut = false;
    const [between, address] = await listening((socket) => {
      const onward = connect(Number(host.port), host.hostname);
      const cut = (): void => {
        socket.destroy();
        onward.destroy();
      };
      socket.on('data', (chunk: Buffer) => {
        if (chunk.includes(cutAt)) {
          isCut = true;
          cut();
        } else onward.write(chunk);
      });
      onward.pipe(socket);
      for (const end of [socket, onward]) end.on('error', cut).on('close', cut);
    });
    t.after(() => {
      between.close();
    });
    const through = new URL(server.url(database));
    through.port = new URL(address).port;
    assert.deepEqual(
      await asProcess(['check'], { [superuserAddress]: through.href }),
      stoppedEarly('check'),
      from,
    );
    assert.ok(isCut, from);
  }
});

test('command: an address is read from the environment, and never printed [NFR-SEC-03]', async () => {
  const { database, environment } = await released();
  const variables = { roles: superuserAddress, migrate: migrationAddress, check: superuserAddress };
  const own = new URL(server.url(database, 'rcm_migration'));
  own.password = hidden;
  const wrong = [
    undefined,
    '',
    ' ',
    hidden,
    `//${hidden}`,
    own.href.replace('postgres:', 'mysql:'),
    own.href.replace('postgres:', 'postgres'),
    ` ${own.href}`,
    `${own.href}\n`,
    own.href.replace(hidden, `${hidden} `),
    own.href.replace(hidden, `${hidden}%ff`),
    own.href.replace(`:${own.port}`, ':99999'),
    // Without a role or a database the driver would take the name of the system's user.
    own.href.replace('rcm_migration', ''),
    own.href.replace(`/${database}`, ''),
    own.href.replace(`/${database}`, '/'),
    `${own.href}?sslrootcert=/${hidden}`,
  ];
  for (const [word, variable] of Object.entries(variables)) {
    for (const [index, address] of wrong.entries()) {
      // The other variable is right: it is not read in place of the one that is wrong.
      const answer = await command([word], { ...environment, [variable]: address });
      assert.deepEqual(answer, notAnAddress(word, variable), `${word}: case ${String(index)}`);
    }
  }
  // An address given as a word is not said again either.
  assert.deepEqual(await command([own.href], environment), usage);

  // PostgreSQL names the role it refuses: that stays unsaid.
  const other = new URL(own);
  other.username = `nobody_${hidden}`;
  for (const [word, variable] of Object.entries(variables)) {
    assert.deepEqual(await command([word], { [variable]: other.href }), answered(word, '28000'));
  }
  const long = own.href.replace('postgres:', 'postgresql:');
  assert.deepEqual(
    await command(['migrate'], { [migrationAddress]: long }),
    done('migrate: nothing to apply'),
  );
});

test('command: the program gives the code and the lines of its word [ADR-041]', async () => {
  const { database, environment } = await released();
  const both = async (...words: string[]): Promise<Answer> => {
    const answer = await asProcess(words, environment);
    assert.deepEqual(answer, await command(words, environment));
    return answer;
  };
  assert.deepEqual(await both(), usage);
  assert.deepEqual(await both('check'), done('check: no difference'));
  server.sql(database, 'GRANT INSERT ON platform.request_key TO rcm_emergency');
  assert.deepEqual(
    await both('check'),
    failed(1, 'check: platform.request_key: rcm_emergency INSERT is held and not declared'),
  );

  const { scripts } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../package.json'), 'utf8'),
  ) as { scripts: Record<string, string> };
  assert.equal(scripts.db, 'node packages/schema/src/command.ts');
});
