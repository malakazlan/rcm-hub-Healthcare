import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { openDatabase } from '@rcm/data';
import { fileService } from '@rcm/file-service';
import { hashOf, purpose } from '@rcm/keyed-hash';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { pageDrawChild, workerFolder } from '@rcm/page-child-test';
import { startProgram, startServer, waitFor, type Program } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { createApp } from './app.ts';
import { keyPorts } from './key-ports.ts';
import { runRelease } from './release-run.ts';
import { listen } from './serve.ts';
import { settingsOf } from './settings.ts';
import { keyDoorOn, type KeyDoor } from './test-support/key-door.ts';
import { freePort, runServer, type RunningServer } from './test-support/run-server.ts';
import { a1, firmA, tokenOf } from './test-support/samples.ts';

// The computer of a developer may have it, for its own network. The key client refuses it.
delete process.env.NODE_EXTRA_CA_CERTS;

const main = join(import.meta.dirname, 'main.ts');

test('api: it listens on the local address only', async (t) => {
  const app = createApp(
    createLogger({ service: 'api', build: 'dev' }, () => undefined),
    'dev',
  );
  t.after(() => app.close());
  await listen(app, 0);
  assert.deepEqual(
    app.addresses().map((bound) => (typeof bound === 'string' ? bound : bound.address)),
    ['127.0.0.1'],
  );
});

test('api: it listens where it is told to, on every address too [NFR-OPS]', async (t) => {
  for (const host of ['0.0.0.0', '::']) {
    const app = createApp(
      createLogger({ service: 'api', build: 'dev' }, () => undefined),
      'dev',
    );
    t.after(() => app.close());
    try {
      await listen(app, 0, host);
    } catch (error) {
      // Only a computer without IPv6 may refuse, and only that address.
      const found = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
      assert.equal(found.filter(({ family }) => family === 'IPv6').length, 0);
      assert.deepEqual([(error as NodeJS.ErrnoException).code, host], ['listen.failed', '::']);
      continue;
    }
    const bound = app.server.address();
    assert.ok(typeof bound === 'object' && bound !== null);
    assert.equal(bound.address, host);
  }

  // The setting reaches it: the default would not be found at this address.
  const server = await runServer(t, { LISTEN_HOST: '0.0.0.0' });
  const health = await fetch(`${server.address.replace('127.0.0.1', '127.0.0.2')}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await server.stop()).status, 0);
});

test('api: its start and stop are logged, and a stop signal closes it first', async (t) => {
  const server = await runServer(t);
  const health = await fetch(`${server.address}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok', build: 'abc1234' });

  const { status, output } = await server.stop();
  assert.equal(status, 0, output);
  const codes = output
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { code: string }).code);
  // The request that was open when the signal came is answered before the end.
  assert.deepEqual(codes, [
    'service.start',
    'files.off',
    'request.done',
    'request.done',
    'service.stop',
  ]);
});

test('api: a port that cannot be used ends it with a code that says so', async (t) => {
  const holder = createServer().listen(0, '127.0.0.1');
  t.after(() => holder.close());
  await once(holder, 'listening');
  const taken = String((holder.address() as AddressInfo).port);

  for (const [port, code, host] of [
    ['http', 'setting.port', '127.0.0.1'],
    ['', 'setting.port', '127.0.0.1'],
    ['65536', 'setting.port', '127.0.0.1'],
    [taken, 'port.taken', '127.0.0.1'],
    // An address for documents, which no computer has.
    [String(await freePort()), 'listen.failed', '192.0.2.1'],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: port, LISTEN_HOST: host },
      encoding: 'utf8',
      // A server that starts after all would run for ever.
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, ''], port);
    const { error } = JSON.parse(stdout.split('\n')[0] ?? '') as { error: { code: string } };
    assert.equal(error.code, code);
  }
});

test('api: a stop signal is heard all the time, and by one listener [NFR-AVL]', async (t) => {
  const telling = `
    process.on('removeListener', (name) => {
      if (name.startsWith('SIG')) console.log('removed ' + name + ', left ' + process.listenerCount(name));
    });`;
  const words = ['--import', `data:text/javascript,${encodeURIComponent(telling)}`, main];
  const env = { ...process.env, PORT: String(await freePort()) };
  const child = spawn(process.execPath, words, { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output += text;
    if (text.includes('"service.start"')) child.kill('SIGTERM');
  });
  await once(child, 'close');
  assert.equal(child.exitCode, 0, output);
  const [first, second, ...lines] = output.trimEnd().split('\n');
  // What listens now was there before the other went.
  assert.deepEqual([first, second], ['removed SIGTERM, left 1', 'removed SIGINT, left 1']);
  const codes = lines.map((line) => (JSON.parse(line) as { code: string }).code);
  assert.deepEqual(codes, ['service.start', 'files.off', 'service.stop']);
});

/** One who may bring, see and take away the files of a practice, by a role of the release. */
const worker = '0193b000-0000-7000-8000-0000000000d1';
const manager = `
  INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
  VALUES ('${firmA}', 'active', false, 'America/New_York');
  INSERT INTO identity.practice (id, firm_id, state) VALUES ('${a1}', '${firmA}', 'active');
  INSERT INTO identity.account (id, firm_id, kind, state)
  VALUES ('${worker}', '${firmA}', 'firm_user', 'active');
  INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
  VALUES ('${firmA}', '${worker}', 'firm_user', 'manager', 'firm', 'in_force');
  INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
  VALUES ('${firmA}', '${worker}', false, '${a1}', 'in_force');
  INSERT INTO identity.session
    (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
  VALUES ('${firmA}', '${worker}',
          decode('${createHash('sha256').update(tokenOf('worker')).digest('hex')}', 'hex'),
          clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`;

const server = startServer();
let databaseUrl: string;
let name: string;
let door: KeyDoor;
/** Holds the store, the quarantine and the lists of the tests below. */
const folder = mkdtempSync(join(tmpdir(), 'rcm-serve-'));
before(async () => {
  name = await productDatabase(server);
  // As a deployment does: what the release brings is what the operations find.
  let said = '';
  const output = { write: (text: string) => (said += text) };
  const environment = {
    RCM_DATABASE_MIGRATION_URL: server.url(name, 'rcm_migration'),
    BUILD: 'a1b2c3d',
  };
  const code = await runRelease(['apply'], environment, { stdout: output, stderr: output });
  assert.equal(code, 0, said);
  server.sql(name, manager);
  databaseUrl = (await productPooler(server)).url(name, 'rcm_application');
  door = await keyDoorOn(server, join(folder, 'keys'));
});
after(async () => {
  await door.end();
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

/** A store and a quarantine that nobody used, as the environment names them. */
function newDirectories(): { RCM_FILE_STORE_DIR: string; RCM_UPLOAD_DIR: string } {
  const own = mkdtempSync(join(folder, 'files-'));
  const [store, quarantine] = [join(own, 'store'), join(own, 'quarantine')];
  for (const path of [store, quarantine]) mkdirSync(path);
  return { RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine };
}
const inside = (path: string): string[] => readdirSync(path);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function ask(
  { address }: RunningServer,
  method: string,
  path: string,
  type: string,
  body: Uint8Array<ArrayBuffer> | string,
): Promise<{ status: number; retry: string | null; body: Record<string, unknown> }> {
  const headers = {
    'content-type': type,
    'x-sample-token': tokenOf('worker'),
    'idempotency-key': randomUUID(),
  };
  const answer = await fetch(`${address}${path}`, { method, headers, body });
  return {
    status: answer.status,
    retry: answer.headers.get('retry-after'),
    body: (await answer.json()) as Record<string, unknown>,
  };
}
const operation = (one: RunningServer, called: string, input: unknown) =>
  ask(one, 'POST', `/api/op/file.upload.${called}`, 'application/json', JSON.stringify(input));
/** Begins an upload over HTTP, sends its bytes and completes it: the upload and what came. */
async function brought(one: RunningServer, bytes: Uint8Array<ArrayBuffer>) {
  const begun = await operation(one, 'begin', { practice: a1, declared_size: bytes.length });
  const { outcome, upload } = begun.body.output as { outcome: string; upload: string };
  assert.deepEqual([begun.status, outcome], [200, 'begun']);
  const path = `/api/upload/${a1}/${upload}/0`;
  const sent = await ask(one, 'PUT', path, 'application/octet-stream', bytes);
  assert.deepEqual(
    [sent.status, sent.body],
    [200, { answer: 'ok', output: { outcome: 'stored', bytes_stored: bytes.length } }],
  );
  const input = { practice: a1, upload, file_name: 'invented.pdf' };
  return { upload, completed: await operation(one, 'complete', input) };
}
/** The lines of the files at the start, each whole but for its time, and no path in any line. */
async function filesLines(one: RunningServer): Promise<Record<string, unknown>[]> {
  const { status, output } = await one.stop();
  assert.equal(status, 0, output);
  assert.equal(output.includes(folder), false, 'a path was written');
  assert.doesNotMatch(output, /invented\.pdf|"dropped"/);
  return output
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ code }) => String(code).startsWith('files.'))
    .map(({ level, code, profile }) => ({
      level,
      code,
      ...(profile !== undefined && { profile }),
    }));
}
/** What a server with files says of them at its start. */
const on = (profile: string): Record<string, unknown>[] => [
  { level: 'info', code: 'files.on', profile },
  // Nothing says yet where a call comes from, so no document leaves (FR-P2-076).
  { level: 'warn', code: 'files.location_unknown' },
];
const running = (t: TestContext, operations: string, more: Record<string, string>) =>
  runServer(t, { RCM_DATABASE_URL: databaseUrl, TEST_OPERATIONS: operations, ...more });

test('serve: with no key client the completion of an upload answers busy and nothing is stored [LD-F-14]', async (t) => {
  const directories = newDirectories();
  const one = await running(t, 'product', directories);
  const { upload, completed } = await brought(one, Uint8Array.from(randomBytes(1000)));
  assert.deepEqual(completed, {
    status: 503,
    retry: '1',
    body: { answer: 'busy', words: 'This could not be done just now, please try again.' },
  });
  const { body } = await operation(one, 'view', { practice: a1, upload });
  const { state, bytes_stored } = body.output as Record<string, unknown>;
  assert.deepEqual([state, bytes_stored], ['open', 1000]);
  assert.deepEqual(inside(directories.RCM_FILE_STORE_DIR), []);
  assert.deepEqual(inside(directories.RCM_UPLOAD_DIR), [`${upload}.chunks`]);
  assert.deepEqual(await filesLines(one), on('dev'));
});

test('serve: with keys an upload is received over HTTP [FR-P4-001]', async (t) => {
  const directories = newDirectories();
  const one = await running(t, 'product with keys', directories);
  const { completed } = await brought(one, Uint8Array.from(randomBytes(1000)));
  const { outcome } = completed.body.output as Record<string, unknown>;
  assert.deepEqual([completed.status, outcome], [200, 'received']);
  assert.equal((await directoryStore(directories.RCM_FILE_STORE_DIR).list()).length, 1);
  assert.deepEqual(inside(directories.RCM_UPLOAD_DIR), []);
  await filesLines(one);
});

test('serve: a server gives no ticket and no download, since it cannot tell where a call comes from [FR-P2-076, SR-P2-041]', async (t) => {
  const directories = newDirectories();
  const downloads = mkdtempSync(join(folder, 'downloads-'));
  const one = await running(t, 'product with keys', {
    ...directories,
    RCM_DOWNLOAD_DIR: downloads,
  });
  const [part, receipt] = [randomUUID(), randomUUID()];
  server.sql(
    name,
    `INSERT INTO files.received_file_live_key (id, firm_id, content_hash)
     VALUES ('${receipt}', '${firmA}', '\\x01${'0a'.repeat(32)}');
     INSERT INTO files.part (id, firm_id, practice_id, receipt_id, number, origin, received_at,
                             received_file_hash, content_hash, page_range, state)
     VALUES ('${part}', '${firmA}', '${a1}', '${receipt}', 1, 'platform', clock_timestamp(),
             '\\x01${'0a'.repeat(32)}', '\\x${'0a'.repeat(32)}', '[1]', 'ready')`,
  );
  const input = JSON.stringify({ practice: a1, part });
  const path = '/api/op/file.download.ticket';
  const refused = await ask(one, 'POST', path, 'application/json', input);
  assert.deepEqual(
    [refused.status, refused.body],
    [200, { answer: 'ok', output: { outcome: 'refused', cause: 'location' } }],
  );
  const ticket = randomBytes(32).toString('base64url');
  const take = await fetch(`${one.address}/api/download/${a1}/${ticket}`, {
    headers: { 'x-sample-token': tokenOf('worker') },
  });
  assert.deepEqual(
    [take.status, await take.json()],
    [404, { answer: 'not_found', words: 'This was not found.' }],
  );
  assert.deepEqual(inside(downloads), []);
  assert.deepEqual(await filesLines(one), on('dev'));
});

test('serve: pages are shown where their settings are, by the jail alone outside of dev; without them there is no route [FR-P4-082, LD-F-15]', async (t) => {
  const directories = newDirectories();
  const [cache, runs] = ['cache-', 'runs-'].map((of) => mkdtempSync(join(folder, of))) as [
    string,
    string,
  ];
  const [interpreter = ''] = pageDrawChild().program;
  const pages = {
    ...{ RCM_PAGE_CACHE_DIR: cache, RCM_PAGE_CACHE_BYTES: '104857600', RCM_SANDBOX_DIR: runs },
    RCM_PAGE_DRAW_VENV: dirname(dirname(interpreter)),
    RCM_PAGE_DRAW_CODE: join(workerFolder, 'page_draw'),
  };
  // What a server that was killed while it drew leaves there: the original in clear.
  mkdirSync(join(runs, 'view', randomUUID()), { recursive: true });
  const [stale = ''] = readdirSync(join(runs, 'view'));
  writeFileSync(join(runs, 'view', stale, 'file'), 'an invented original');
  const path = `/api/page/${a1}/${randomUUID()}`;
  const seen = async (one: RunningServer): Promise<unknown[]> => {
    const headers = { 'x-sample-token': tokenOf('worker') };
    const answer = await fetch(`${one.address}${path}`, { headers });
    return [answer.status, await answer.json()];
  };
  const one = await running(t, 'product with keys', { ...directories, ...pages });
  assert.deepEqual(await seen(one), [404, { answer: 'not_found', words: 'This was not found.' }]);
  assert.deepEqual(inside(runs), []);
  // The next one finds nothing there, and starts too.
  await running(t, 'product with keys', { ...directories, ...pages });
  const without = await running(t, 'product with keys', newDirectories());
  assert.deepEqual(await seen(without), [404, { error: 'not_found' }]);

  const list = join(folder, 'accepted-pages');
  writeFileSync(list, '');
  for (const [more, code] of [
    [{ RCM_PAGE_CACHE_BYTES: '1' }, 'setting.rcm_page_cache_bytes'],
    [
      { RCM_PROFILE: 'start', RCM_ACCEPTED_FILES: list, RCM_NSJAIL: undefined },
      'setting.rcm_nsjail',
    ],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: '1', ...directories, ...pages, ...more },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, '']);
    const { error } = JSON.parse(stdout) as { error: { code: string } };
    assert.equal(error.code, code);
    assert.equal(stdout.includes(folder), false);
  }
});

test('serve: without RCM_FILE_STORE_DIR the file operations are not registered and the server starts as before [LD-F-15]', async (t) => {
  const one = await running(t, 'product with keys', {});
  const called = await operation(one, 'begin', { practice: a1, declared_size: 1 });
  assert.deepEqual(
    [called.status, called.body],
    [404, { answer: 'not_found', words: 'This was not found.' }],
  );
  const path = `/api/upload/${a1}/${randomUUID()}/0`;
  const sent = await ask(one, 'PUT', path, 'application/octet-stream', 'a');
  assert.deepEqual([sent.status, sent.body], [404, { error: 'not_found' }]);
  assert.equal((await fetch(`${one.address}/readyz`)).status, 200);
  assert.deepEqual(await filesLines(one), [{ level: 'info', code: 'files.off' }]);
});

test('serve: a server with the two directories and without a database says that its files are off [LD-F-15]', async (t) => {
  const one = await runServer(t, newDirectories());
  assert.deepEqual(await filesLines(one), [{ level: 'info', code: 'files.off' }]);
});

test('settings: under RCM_PROFILE=start the accepted list is read, a hash off it refuses a completion, and a missing or malformed list refuses the start [LD-F-8]', async (t) => {
  const directories = newDirectories();
  const [listed, off] = [randomBytes(1000), randomBytes(1000)].map((made) => Uint8Array.from(made));
  assert.ok(listed && off);
  const list = join(folder, 'accepted');
  writeFileSync(list, `# what may be received\n${sha256(listed)}\n`);
  const start = { ...directories, RCM_PROFILE: 'start', RCM_ACCEPTED_FILES: list };
  const one = await running(t, 'product with keys', start);

  const refused = (await brought(one, off)).completed;
  assert.deepEqual(
    [refused.status, refused.body],
    [200, { answer: 'ok', output: { outcome: 'not_accepted', reason: 'not_demonstration_file' } }],
  );
  const store = directoryStore(directories.RCM_FILE_STORE_DIR);
  assert.deepEqual([await store.list(), inside(directories.RCM_UPLOAD_DIR)], [[], []]);
  const taken = (await brought(one, listed)).completed;
  assert.equal((taken.body.output as Record<string, unknown>).outcome, 'received');
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await filesLines(one), on('start'));

  const wrong = join(folder, 'malformed');
  writeFileSync(wrong, `${sha256(listed)}\n${sha256(off)} \n`);
  for (const [more, code] of [
    [{ RCM_PROFILE: 'start' }, 'setting.accepted_files'],
    [{ RCM_PROFILE: 'start', RCM_ACCEPTED_FILES: wrong }, 'setting.accepted_files'],
    [{ RCM_PROFILE: 'real' }, 'setting.profile'],
    [{ RCM_UPLOAD_DIR: directories.RCM_FILE_STORE_DIR }, 'setting.file_dirs'],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: '1', ...directories, ...more },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, '']);
    const [line, ...others] = stdout.trimEnd().split('\n');
    assert.deepEqual(others, []);
    const { error } = JSON.parse(line ?? '') as { error: { code: string } };
    assert.equal(error.code, code);
    assert.equal(stdout.includes(folder) || stdout.includes(sha256(off)), false);
  }
});

const busy = {
  status: 503,
  retry: '1',
  body: { answer: 'busy', words: 'This could not be done just now, please try again.' },
};
/** Starts the key service, always at the same port, and waits until its door is open. */
async function openDoor(t: TestContext): Promise<Program> {
  const service = startProgram(t, door.program.file, door.program.env);
  await waitFor('the key door', () => service.isOver() || service.output().includes('keys.ready'));
  assert.ok(!service.isOver(), service.output());
  return service;
}
const completeAgain = (one: RunningServer, upload: string) =>
  operation(one, 'complete', { practice: a1, upload, file_name: 'invented.pdf' });
const outcomeOf = ({ body }: { body: Record<string, unknown> }): unknown =>
  (body.output as { outcome: string } | undefined)?.outcome;
const stateOf = async (one: RunningServer, upload: string): Promise<unknown> => {
  const { body } = await operation(one, 'view', { practice: a1, upload });
  return (body.output as { state: string }).state;
};
const readyz = async ({ address }: RunningServer): Promise<number> =>
  (await fetch(`${address}/readyz`)).status;
const codesOf = (output: string): string[] =>
  output
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { code: string }).code)
    .filter((code) => /^(?:key|upload|error)/.test(code));

test('serve: through the key service an upload completes and opens again, and an outage of it is waited out [LD-208, FR-P4-001, ST-P4-023]', async (t) => {
  const service = await openDoor(t);
  const directories = newDirectories();
  const one = await running(t, 'product', { ...directories, ...door.settings });
  const bytes = Uint8Array.from(randomBytes(3000));

  // The firm has no keys yet: as the upload answers that, and once more when they are made.
  const { upload, completed } = await brought(one, bytes);
  assert.deepEqual(completed, busy);
  assert.equal(await stateOf(one, upload), 'open');
  assert.ok((await door.store.createFirm(firmA)).ok);
  assert.equal(outcomeOf(await completeAgain(one, upload)), 'received');
  assert.equal(await stateOf(one, upload), 'complete');

  // The hash by which the firm knows the bytes is made with the key of the store.
  const leaf = await door.store.leafKeys(firmA);
  assert.ok(leaf.ok);
  const sha = createHash('sha256').update(bytes).digest();
  const hash = Buffer.from(hashOf(purpose('file_content'), leaf.hash.keys, { sha256: sha }));
  const of = `FROM files.received_file WHERE upload_id = '${upload}'`;
  assert.equal(
    server.sql(
      name,
      `SELECT count(*) FROM files.received_file_live_key
        WHERE content_hash = '\\x${hash.toString('hex')}'`,
    ),
    '1',
  );

  // The object opens with the key that the service kept, for another process.
  const settings = settingsOf(door.settings).keys;
  const ports = keyPorts(settings, () => assert.fail('a line of the key client'));
  const store = directoryStore(directories.RCM_FILE_STORE_DIR);
  const database = openDatabase({
    ...{ connectionString: databaseUrl, tables, connections: 1 },
    onUnrecorded: () => undefined,
  });
  try {
    const object = server.sql(name, `SELECT object ${of}`);
    const found = await database.inScope(tokenOf('worker'), async (tx) => {
      const actor = { user: tx.principal.accountId };
      const parts: Uint8Array[] = [];
      const clear = await fileService({ store, keys: ports.keys }).openObject(tx, object, actor);
      for await (const part of clear) parts.push(part);
      return Buffer.concat(parts);
    });
    assert.ok(found.opened && found.value.equals(bytes));
  } finally {
    ports.close();
    await database.end();
  }

  // The door goes away: the server serves on, and an upload waits.
  service.signal('SIGTERM');
  assert.equal(await service.ended, 0);
  const late = await brought(one, Uint8Array.from(randomBytes(500)));
  assert.deepEqual(late.completed, busy);
  assert.equal(await stateOf(one, late.upload), 'open');
  assert.equal(await readyz(one), 200);
  const back = await openDoor(t);
  assert.equal(outcomeOf(await completeAgain(one, late.upload)), 'received');

  const { status, output } = await one.stop();
  assert.equal(status, 0, output);
  assert.deepEqual(codesOf(output), ['upload.firm_without_keys', 'key_client.silent']);
  // Nobody wrote a key down, nor a file, nor a path.
  const all = output + service.output() + back.output();
  for (const kind of ['data', 'hash'] as const) {
    const key: Buffer = leaf[kind].keys(1)?.export() ?? assert.fail();
    for (const form of ['hex', 'base64', 'base64url'] as const) {
      assert.ok(!all.includes(key.toString(form).slice(0, 20)), kind);
    }
  }
  assert.ok(!output.includes(folder));
});

test('serve: without the files of the key service, or without the service, the server starts and is ready [LD-208, LD-190]', async (t) => {
  const nowhere = join(folder, 'nowhere');
  for (const more of [
    { RCM_KEYS_CERTIFICATE: nowhere, RCM_KEYS_KEY: nowhere, RCM_KEYS_AUTHORITY: nowhere },
    { RCM_KEYS_URL: `https://localhost:${String(await freePort())}` },
  ]) {
    const one = await running(t, 'product', { ...newDirectories(), ...door.settings, ...more });
    assert.equal(await readyz(one), 200);
    const { upload, completed } = await brought(one, Uint8Array.from(randomBytes(100)));
    assert.deepEqual(completed, busy);
    assert.equal(await stateOf(one, upload), 'open');
    const { status, output } = await one.stop();
    assert.equal(status, 0);
    assert.deepEqual(codesOf(output), ['key_client.silent']);
    assert.ok(!output.includes(folder));
  }
});

test('serve: a wrong setting of the key service ends the server with one line that names it [LD-208]', () => {
  const { RCM_KEYS_KEY, ...three } = door.settings;
  const inClear = 'http://localhost:4200';
  for (const [env, code] of [
    [three, 'setting.rcm_keys_key'],
    [{ RCM_KEYS_KEY }, 'setting.rcm_keys_url'],
    [{ ...door.settings, RCM_KEYS_URL: inClear }, 'setting.rcm_keys_url'],
    [{ ...door.settings, NODE_EXTRA_CA_CERTS: '' }, 'setting.node_extra_ca_certs'],
    [
      { ...door.settings, NODE_TLS_REJECT_UNAUTHORIZED: '1' },
      'setting.node_tls_reject_unauthorized',
    ],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: '1', ...env },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, ''], code);
    const [line = '', ...others] = stdout.trimEnd().split('\n');
    assert.deepEqual(others, []);
    assert.equal((JSON.parse(line) as { error: { code: string } }).error.code, code);
  }
});

test('serve: a stop lets the request that waits for a key have it, and cuts it at the limit [LD-208, NFR-AVL]', async (t) => {
  // The first test above made its keys; alone, this one makes them.
  await door.store.createFirm(firmA);
  const service = await openDoor(t);
  for (const isCut of [false, true]) {
    const one = await running(t, 'product', {
      ...{ ...newDirectories(), ...door.settings },
      ...(isCut ? { TEST_STOP_LIMIT: '100' } : {}),
    });
    // It has the key for the hash from the first, and asks the door for that of the object.
    assert.equal(
      outcomeOf((await brought(one, Uint8Array.from(randomBytes(100)))).completed),
      'received',
    );
    const input = { practice: a1, declared_size: 10 };
    const begun = await operation(one, 'begin', input);
    const { upload } = begun.body.output as { upload: string };
    const path = `/api/upload/${a1}/${upload}/0`;
    await ask(one, 'PUT', path, 'application/octet-stream', Uint8Array.from(randomBytes(10)));
    service.signal('SIGSTOP');
    const completing = completeAgain(one, upload).then(outcomeOf, () => 'cut');
    await new Promise((resolve) => setTimeout(resolve, 100));
    one.signal();
    if (!isCut) await new Promise((resolve) => setTimeout(resolve, 200));
    if (!isCut) service.signal('SIGCONT');
    assert.equal(await completing, isCut ? 'cut' : 'received');
    assert.equal(await one.ended, 0, one.output());
    if (isCut) service.signal('SIGCONT');
    // Cut, it was not left to end at a limit of its own, which would have been told.
    assert.deepEqual(codesOf(one.output()), []);
  }
});
