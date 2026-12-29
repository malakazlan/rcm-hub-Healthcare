import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { connect as connectSecurely } from 'node:tls';
import { inside, stackSuite, until, type Ended, type Project } from '@rcm/test-db';

const file = resolve(import.meta.dirname, '../../../deploy/compose.yaml');
const suite = stackSuite('rcm-kst');
const { attempted, isHealthy, logOf, makeNetwork, makeVolume, once, run } = suite;

let images: { database: string; application: string };
/** The network of the proxy, on which there are others. */
let shared: string;
let project: Project;
let compose: Project['compose'];

/** All that stays but the workers, which cannot be well before a release has made their roles. */
const served = ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys'];

/** Many times what a test here takes, so that one that is stuck is ended and named. */
const limit = { timeout: 300_000 };
before(() => {
  images = {
    database: suite.buildImage('database', suite.buildContext('database')),
    application: suite.buildImage('application', suite.buildContext('application')),
  };
  shared = makeNetwork();
  project = suite.project(file, {
    // By their identifiers: a digest of a registry needs one, and its form is held by `check`.
    RCM_DATABASE_IMAGE: images.database,
    RCM_APPLICATION_IMAGE: images.application,
    RCM_BUILD: 'a1b2c3d4e5f6',
    RCM_PROXY_NETWORK: shared,
  });
  ({ compose } = project);
}, limit);
after(suite.removeAll, limit);

const works = ({ status, stdout, stderr }: Ended): string => {
  assert.equal(status, 0, stderr);
  return stdout;
};
const inspected = (name: string, format: string): string =>
  run(['inspect', `--format=${format}`, name]).trim();
const stateOf = (service: string): string =>
  inspected(project.of(service), '{{.State.Status}} {{.State.ExitCode}}');
const restartsOf = (service: string): number =>
  Number(inspected(project.of(service), '{{.RestartCount}}'));

/** The bytes of every log so far: those of a container go with it. */
const logs: Buffer[] = [];
const keepLogs = (): void => {
  for (const service of ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys']) {
    const cli = process.env.CONTAINER_CLI ?? 'docker';
    const { stdout, stderr } = spawnSync(cli, ['logs', project.of(service)]);
    logs.push(stdout, stderr);
  }
};
/** A one-time command of the stack, as a release runs it. */
const release = (word: string, ...more: string[]): Ended => {
  const ended = compose('run', '--rm', `rcm-${word}`, ...more);
  logs.push(Buffer.from(ended.stdout + ended.stderr));
  return ended;
};

/** The status of a path of a server, asked for inside its own container. */
const answered = (service: string, path: string): string =>
  run([
    ...['exec', project.of(service), 'node', '--eval'],
    `fetch('http://127.0.0.1:4100${path}').then(
      ({ status }) => console.log(status), () => console.log('nobody'))`,
  ]).trim();
const isReady = (service: string): boolean =>
  stateOf(service) === 'running 0' && answered(service, '/readyz') === '200';
/** Longer than Docker waits before it starts a container again. */
const keysAreReady = (): Promise<void> =>
  until('the key service is ready', 70, () => isReady('rcm-keys'));
const serverIsReady = (): Promise<void> =>
  until('the server is ready', 30, () => isReady('rcm-api'));

const [firm, other] = ['0a', '0b'].map((end) => `0193a000-0000-7000-8000-0000000000${end}`);
const fetching = { operation: 'leaf.fetch', firm };

/** Asks at the door of the keys with the certificate of a folder, and prints what came of it. */
const asks = (folder: string, pair: string, requests: object[]): string => `
  const { existsSync, readFileSync } = require('node:fs');
  const { request } = require('node:https');
  const { randomBytes } = require('node:crypto');
  const read = (name) =>
    existsSync('${folder}/' + name) ? readFileSync('${folder}/' + name) : undefined;
  const own = { cert: read('${pair}.crt'), key: read('${pair}.key'), ca: read('authority.crt') };
  const ask = (body) => new Promise((resolve) => {
    const id = randomBytes(16).toString('base64url');
    // Only a caller that the door does not know is answered without the name of its request.
    const readOf = ({ id: said, ...answer }) =>
      said === id || (said === undefined && answer.reason === 'not_allowed') ? answer : 'no id';
    const asked = request('https://rcm-keys:4200/v1', {
      ...own, method: 'POST', agent: false, timeout: 15_000,
      headers: { 'Content-Type': 'application/json' },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk)).on('end', () => resolve(readOf(JSON.parse(text))));
      response.on('error', ({ code }) => resolve(code));
    });
    asked.on('timeout', () => asked.destroy(new Error('silent')));
    asked.on('error', ({ code, message }) => resolve(code ?? message)).end(JSON.stringify({ ...body, id }));
  });
  (async () => {
    const answers = [];
    for (const one of ${JSON.stringify(requests)}) answers.push(await ask(one));
    console.log(JSON.stringify(answers));
  })();`;
const identity = '/run/rcm/identity';
/** The server itself asks, with what is mounted in its container. */
const serverAsks = (requests: object[], folder = identity): unknown[] => {
  const words = ['node', '--eval', asks(folder, 'client', requests)];
  return JSON.parse(run(['exec', project.of('rcm-api'), ...words])) as unknown[];
};
const folderOf = (subpath: string): string =>
  `--mount=type=volume,src=${project.name}_certificates,dst=/own,volume-subpath=${subpath},readonly`;
/** Another container on that network asks, as the user and with the folder of a process. */
const strangerAsks = (user: number, subpath: string, pair = 'client'): unknown[] => {
  const options = [`--user=${String(user)}`, `--network=${project.name}_door`, folderOf(subpath)];
  const words = ['node', '--eval', asks('/own', pair, [fetching])];
  return JSON.parse(works(once(options, images.application, words))) as unknown[];
};

interface Versions {
  keys: { version: number; key: string }[];
}
interface Leaves {
  ok: boolean;
  data: Versions;
  hash: Versions;
}
let leaves: Leaves;

const place = '/run/rcm/root';
/** Runs a command over the volume of the root, as a user of the computer that has it. */
const overRoot = (user: string, words: string[], ...options: string[]): Ended =>
  once(
    [`--user=${user}`, '--network=none', `--volume=${project.name}_root:${place}`, ...options],
    images.database,
    words,
  );
const sumOfRoot = (): string => works(overRoot('root', ['sha256sum', `${place}/root.key`]));
const asSuperuser = (database: string, ...command: string[]): string[] => [
  ...['exec', project.of('rcm-database'), ...command],
  ...[`--host=${inside.socket}`, `--dbname=${database}`],
];
const sql = (database: string, text: string): string[] => [
  ...asSuperuser(database, 'psql'),
  ...['--no-psqlrc', '--tuples-only', '--no-align', `--command=${text}`],
];
const endConnections =
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'rcm_keys'";

test(
  'key stack: without its root it gives nothing, and the others do as if it were not there [LD-190]',
  limit,
  async () => {
    assert.equal(
      works(release('certificates')),
      `made in ${inside.certificates}, for 90 days: authority.crt pooler` +
        ' rcm_application rcm_resolve rcm_emergency rcm_queue rcm_job_interactive rcm_job_normal rcm_job_bulk rcm_key_service keys id_api\n',
    );
    const first = release('keyinit');
    assert.deepEqual(
      [first.status, first.stdout],
      [2, 'init: the root file is not right: absent\n'],
    );

    // The start says that one is missing, and leaves the others at work.
    assert.notEqual(compose('up', '--detach', '--wait', ...served).status, 0);
    for (const service of ['rcm-database', 'rcm-pooler', 'rcm-api']) {
      await until(`${service} is healthy`, 60, () => isHealthy(project.of(service)));
      assert.equal(restartsOf(service), 0);
    }
    assert.equal(answered('rcm-api', '/healthz'), '200');
    await until('it was tried again', 30, () => restartsOf('rcm-keys') > 1);
    const lines = logOf(project.of('rcm-keys')).trim().split('\n');
    for (const line of lines) assert.match(line, /"code":"keys\.no_root","reason":"absent"/);
    // While it runs its last end is not told.
    await until('it has ended again', 30, () => /^\w+ 2$/.test(stateOf('rcm-keys')));
  },
);

test(
  'key stack: started before its database is there, it becomes ready without a restart, and a second run changes nothing [LD-190]',
  limit,
  async () => {
    assert.equal(works(release('keyroot')), 'root: made\n');
    keepLogs();
    // The start waits until each is alive. The key service is, and says that it is not ready.
    works(compose('rm', '--stop', '--force', 'rcm-keys'));
    works(compose('up', '--detach', '--wait', ...served));
    assert.ok(isHealthy(project.of('rcm-keys')));
    assert.deepEqual(
      ['/healthz', '/readyz'].map((path) => answered('rcm-keys', path)),
      ['200', '503'],
    );
    // There is no database of the keys yet, and then it is empty. The whole order of a release,
    // twice, is a test of the stack in `packages/test-db`.
    for (const word of ['roles', 'keyroles', 'migrate', 'keymigrate']) works(release(word));
    await until('it finds no key', 30, () =>
      logOf(project.of('rcm-keys')).includes('keys.no_platform'),
    );
    assert.equal(answered('rcm-keys', '/readyz'), '503');
    assert.equal(works(release('keyinit')), 'init: made\n');
    await keysAreReady();
    assert.equal(restartsOf('rcm-keys'), 0);
    await serverIsReady();

    // The same again changes nothing.
    const keyRows = (): string =>
      run([...asSuperuser('rcm_keys', 'pg_dump'), '--data-only', '--schema=keys']).replaceAll(
        /^\\(?:un)?restrict .*\n/gm,
        '',
      );
    const [root, rows] = [sumOfRoot(), keyRows()];
    assert.match(rows, /COPY keys\.wrapping_key/);
    const again = release('keyroot');
    assert.deepEqual([again.status, again.stdout], [1, 'root: there already\n']);
    assert.equal(works(release('keyinit')), 'init: there already\n');
    assert.deepEqual([sumOfRoot(), keyRows()], [root, rows]);
  },
);

test(
  'key stack: no word given to the command of the root shows it or puts another in its place [LD-190]',
  limit,
  () => {
    const root = sumOfRoot();
    // One container, as the step has it, in which each is tried.
    const words = ['', 'show', 'replace', 'make --replace', `make ${place}`];
    const tries = words.map((more) => `node apps/keys/src/root.ts ${more}; echo $?`).join('; ');
    const said = works(release('keyroot', 'sh', '-c', tries));
    assert.equal(said, 'root: give the one word make\n2\n'.repeat(words.length));
    assert.equal(sumOfRoot(), root);
  },
);

test(
  'key stack: the root is of the key service alone, and no other container sees it [LD-190]',
  limit,
  () => {
    // One line of the version, 64 characters for 32 bytes, and its end. Nothing stands beside it.
    const listed = `cd ${place} && find . -type f -exec stat --format='%a %u %g %s %n' {} +`;
    assert.equal(works(overRoot('root', ['sh', '-c', listed])), '400 1105 1105 67 ./root.key\n');
    const form = ['grep', '-Ecx', '1 [0-9a-f]{64}', `${place}/root.key`];
    assert.equal(works(overRoot('1105', form)), '1\n');
    const users = ['1000 1000', '1101 1100', '1102 1100', '1104 1100', '999 1100', '1103 1103'];
    const as = (user: string): string => {
      const [uid = '', gid = ''] = user.split(' ');
      return `setpriv --reuid=${uid} --regid=${gid} --clear-groups cat ${place}/root.key 2>&1`;
    };
    const refusals = works(
      overRoot('root', ['sh', '-c', `${users.map(as).join('; ')}; ${as('1105 1105')} | wc -c`]),
    );
    assert.equal(
      refusals,
      `cat: ${place}/root.key: Permission denied\n`.repeat(users.length) + '67\n',
      'the last is the control',
    );

    const seen = Object.fromEntries(
      ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys'].map((service) => [
        service,
        inspected(project.of(service), '{{range .Mounts}}{{.Name}} {{.RW}},{{end}}')
          .split(',')
          .filter((mount) => mount.startsWith(`${project.name}_root`)),
      ]),
    );
    assert.deepEqual(seen, {
      'rcm-database': [],
      'rcm-pooler': [],
      'rcm-api': [],
      'rcm-keys': [`${project.name}_root false`],
    });
  },
);

test(
  'key stack: the server makes a firm and fetches its keys, and no other certificate of the stack is let in [LD-190, NFR-KEY-05]',
  limit,
  () => {
    const [made, found] = serverAsks([{ operation: 'firm.create', firm }, fetching]);
    assert.deepEqual(made, { ok: true });
    leaves = found as Leaves;
    assert.equal(leaves.ok, true);
    for (const { keys } of [leaves.data, leaves.hash]) {
      assert.deepEqual(
        keys.map(({ version, key }) => [version, Buffer.from(key, 'base64').length]),
        [[1, 32]],
      );
    }
    const refused = [{ ok: false, reason: 'not_allowed' }];
    // In the same container, with the certificate that is for the pooler.
    assert.deepEqual(serverAsks([fetching], inside.certificates), refused);
    assert.deepEqual(strangerAsks(1000, 'rcm_application'), refused);
    assert.deepEqual(strangerAsks(1105, 'rcm_key_service'), refused);
    assert.deepEqual(strangerAsks(1103, 'rcm_emergency'), refused);
    // The control: the same container with the right folder.
    assert.deepEqual(strangerAsks(1000, 'id_api'), [leaves]);
    // The certificate of a door is no caller's, and without one there is no call.
    for (const [user, subpath, pair] of [
      [1105, 'keys', 'server'],
      [1000, 'id_api', 'none'],
    ] as const) {
      const [said] = strangerAsks(user, subpath, pair);
      assert.match(String(said), /^(?:ERR_SSL_|ECONNRESET|EPIPE)/, subpath);
    }
  },
);

test(
  'key stack: the certificate that opens the door of the keys opens nothing at the pooler [LD-190]',
  limit,
  () => {
    // One container with both folders of the server, which knocks at every name.
    const knocks = `
      enter() {
        printf 'SELECT session_user \\\\bind \\\\g\\n' |
          psql --no-psqlrc --tuples-only --no-align "host=rcm-pooler port=6432 dbname=$3 user=$2 \
            sslmode=verify-full sslrootcert=$1/authority.crt sslcert=$1/client.crt \
            sslkey=$1/client.key" 2>&1 | tr '\\n' ' '
        echo
      }
      enter /role rcm_application rcm
      for database in rcm rcm_keys; do
        for user in rcm_application rcm_emergency rcm_key_service rcm_migration \
          rcm_keys_migration postgres id.api api; do
          enter /own "$user" "$database"
        done
      done`;
    const options = [
      ...['--user=1000', `--network=${project.name}_door`],
      ...[folderOf('id_api'), folderOf('rcm_application').replace('/own', '/role')],
    ];
    const [control, ...refused] = works(once(options, images.database, ['bash', '-c', knocks]))
      .trimEnd()
      .split('\n');
    assert.equal(control, 'rcm_application ', 'the control');
    assert.equal(refused.length, 16);
    // The pooler refuses it, and not the client.
    for (const line of refused) assert.match(line, /^psql: error: .*FATAL: /);
  },
);

/** What no log may hold beside the keys: the files that were sent, and the key of a certificate. */
const hidden: Buffer[] = [];
const practice = '0193a000-0000-7000-8000-0000000000a1';
const account = '0193a000-0000-7000-8000-0000000000d1';
const token = randomBytes(32).toString('base64url');
/** An invented firm, with one person who may upload for its practice. */
const uploader = `
  INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
  VALUES ('${String(firm)}', 'active', false, 'America/New_York');
  INSERT INTO identity.practice (id, firm_id, state)
  VALUES ('${practice}', '${String(firm)}', 'active');
  INSERT INTO identity.account (id, firm_id, kind, state)
  VALUES ('${account}', '${String(firm)}', 'firm_user', 'active');
  INSERT INTO identity.permission_key (name, permission_group) VALUES ('file.upload', 'work');
  INSERT INTO identity.permission
    (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
  VALUES ('file.upload', 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force');
  INSERT INTO identity.role_key (code, side) VALUES ('uploader', 'firm');
  INSERT INTO identity.role (code, name, version, release, state)
  VALUES ('uploader', 'uploader', 1, 'r1', 'in_force');
  INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
  SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
  INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
  VALUES ('${String(firm)}', '${account}', 'firm_user', 'uploader', 'firm', 'in_force');
  INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
  VALUES ('${String(firm)}', '${account}', false, '${practice}', 'in_force');
  INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at,
                                last_activity_at, last_authenticated_at, state)
  VALUES ('${String(firm)}', '${account}',
          decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
          clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`;
/**
 * The stack has no directories for files yet, and the product signs nobody in. So the server of
 * the image runs a second time beside the one of the stack: in the same container, with its
 * settings and certificates, and with what is missing laid over it. The container keeps this in
 * memory, and loses it with its end.
 */
const secondServer = `
  import { createHash } from 'node:crypto';
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { keyPorts } from '/app/apps/api/src/key-ports.ts';
  import { serve } from '/app/apps/api/src/serve.ts';
  import { settingsOf } from '/app/apps/api/src/settings.ts';
  import { fileService } from '/app/packages/file-service/src/index.ts';
  import { directoryStore } from '/app/packages/object-store/src/index.ts';
  const [store, quarantine] = ['/tmp/store', '/tmp/quarantine'];
  for (const path of [store, quarantine]) mkdirSync(path);
  writeFileSync('/tmp/second.pid', String(process.pid));
  const env = {
    ...process.env, PORT: '4101', LISTEN_HOST: '127.0.0.1', RCM_DATABASE_CONNECTIONS: '2',
    RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine,
  };
  const { keys } = keyPorts(settingsOf(env).keys, () => undefined);
  await serve(env, {
    tokenOf: ({ headers }) => headers['x-test-token'],
    addRoutes: (app, database) => {
      app.get('/opened/:object', async ({ headers, params }) => {
        const opened = await database.inScope(headers['x-test-token'], async (tx) => {
          const files = fileService({ store: directoryStore(store), keys });
          const actor = { user: tx.principal.accountId };
          const hash = createHash('sha256');
          for await (const part of await files.openObject(tx, params.object, actor)) hash.update(part);
          return hash.digest('hex');
        });
        return { opened };
      });
    },
  });`;
/** One request to that server, and the status and the body of its answer. */
const secondAnswers = (method: string, path: string, body?: object | Buffer): [number, unknown] => {
  const isBytes = Buffer.isBuffer(body);
  const headers = {
    'x-test-token': token,
    ...(body === undefined ? {} : { 'idempotency-key': randomUUID() }),
    ...(body === undefined
      ? {}
      : { 'content-type': isBytes ? 'application/octet-stream' : 'application/json' }),
  };
  const text = isBytes ? body.toString('base64') : JSON.stringify(body ?? {});
  const script = `
    const bytes = Buffer.from('${text}', '${isBytes ? 'base64' : 'utf8'}');
    fetch('http://127.0.0.1:4101${path}', {
      method: '${method}', headers: ${JSON.stringify(headers)},
      ...(${String(body !== undefined)} ? { body: bytes } : {}),
    }).then(async (answer) => console.log(JSON.stringify([answer.status, await answer.json()])),
      () => console.log('[0, null]'));`;
  const said = run(['exec', project.of('rcm-api'), 'node', '--eval', script]);
  return JSON.parse(said) as [number, unknown];
};
interface Said {
  output: { outcome: string; upload: string; received_file: string; state: string };
}
const operation = (called: string, input: object): [number, Said] =>
  secondAnswers('POST', `/api/op/file.upload.${called}`, { practice, ...input }) as [number, Said];

test(
  'key stack: a file is stored and opened with keys of the service, and an outage of it is waited out [LD-208, FR-P4-001, ST-P4-023]',
  limit,
  async () => {
    const container = project.of('rcm-api');
    const inIt = (...words: string[]): string => run(['exec', container, ...words]);
    // What the server of the stack was started with, which refuses four that are not right.
    const names = inIt('env').split('\n');
    assert.deepEqual(names.filter((one) => one.startsWith('RCM_KEYS_')).sort(), [
      'RCM_KEYS_AUTHORITY=/run/rcm/identity/authority.crt',
      'RCM_KEYS_CERTIFICATE=/run/rcm/identity/client.crt',
      'RCM_KEYS_KEY=/run/rcm/identity/client.key',
      ['RCM_KEYS_URL', 'https://rcm-keys:4200'].join('='),
    ]);
    const ofImage = run(['image', 'inspect', '--format={{json .Config.Env}}', images.application]);
    for (const name of ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_OPTIONS']) {
      assert.ok(!names.some((one) => one.startsWith(name)) && !ofImage.includes(name), name);
    }

    run(sql('rcm', uploader));
    works(release('operations'));
    run(['exec', '--interactive', container, 'sh', '-c', 'cat > /tmp/second.mjs'], secondServer);
    run([
      ...['exec', '--detach', container],
      ...['sh', '-c', 'exec node /tmp/second.mjs > /tmp/second.log 2>&1'],
    ]);
    await until('the second server is ready', 30, () => secondAnswers('GET', '/readyz')[0] === 200);

    const sent = (): { upload: string; bytes: Buffer } => {
      const bytes = randomBytes(2000);
      hidden.push(bytes);
      const [status, { output }] = operation('begin', { declared_size: bytes.length });
      assert.deepEqual([status, output.outcome], [200, 'begun']);
      const [stored] = secondAnswers('PUT', `/api/upload/${practice}/${output.upload}/0`, bytes);
      assert.equal(stored, 200);
      return { upload: output.upload, bytes };
    };
    const complete = (upload: string): [number, Said] =>
      operation('complete', { upload, file_name: 'invented.pdf' });
    const isStored = ({ upload, bytes }: { upload: string; bytes: Buffer }): void => {
      const [status, { output }] = complete(upload);
      assert.deepEqual([status, output.outcome], [200, 'received']);
      const file = `SELECT object FROM files.received_file WHERE id = '${output.received_file}'`;
      const [, opened] = secondAnswers('GET', `/opened/${run(sql('rcm', file)).trim()}`);
      const value = createHash('sha256').update(bytes).digest('hex');
      assert.deepEqual(opened, { opened: { opened: true, value } });
    };
    isStored(sent());

    works(compose('stop', 'rcm-keys'));
    const waiting = sent();
    const [status, answer] = complete(waiting.upload);
    assert.deepEqual([status, (answer as unknown as { answer: string }).answer], [503, 'busy']);
    assert.equal(operation('view', { upload: waiting.upload })[1].output.state, 'open');
    assert.ok(isHealthy(container) && isReady('rcm-api'));
    assert.equal(secondAnswers('GET', '/readyz')[0], 200);
    works(compose('start', 'rcm-keys'));
    await keysAreReady();
    isStored(waiting);

    inIt('sh', '-c', 'kill "$(cat /tmp/second.pid)"');
    await until('its end', 30, () => inIt('cat', '/tmp/second.log').includes('service.stop'));
    const log = inIt('cat', '/tmp/second.log');
    assert.match(log, /"code":"key_client\.silent"/);
    logs.push(Buffer.from(log));
    // The lines of its key in PEM, each of which would tell a part of it.
    const pem = inIt('cat', `${identity}/client.key`).trim().split('\n').slice(1, -1);
    assert.ok(pem.length > 0);
    hidden.push(...pem.map((line) => Buffer.from(line, 'base64')));
    assert.equal(restartsOf('rcm-api'), 0);
  },
);

/** Whether a port of an address takes a connection of this computer. */
const isOpen = (host: string, port: number): Promise<boolean> =>
  new Promise((resolved) => {
    const socket = connect({ host, port, timeout: 3000 });
    const end = (open: boolean) => (): void => {
      socket.destroy();
      resolved(open);
    };
    socket.on('connect', end(true)).on('timeout', end(false)).on('error', end(false));
  });

test(
  'key stack: the door of the keys is on its own network alone, and its health is told inside the container only [LD-190]',
  limit,
  async () => {
    const container = project.of('rcm-keys');
    const networks = JSON.parse(
      inspected(container, '{{json .NetworkSettings.Networks}}'),
    ) as Record<string, { IPAddress: string }>;
    assert.deepEqual(Object.keys(networks), [`${project.name}_door`]);
    const address = networks[`${project.name}_door`]?.IPAddress ?? '';
    assert.match(address, /^\d+(?:\.\d+){3}$/);
    assert.equal(attempted(['port', container]).stdout, '', 'it is published nowhere');

    const knocks = `
      const { connect } = require('node:net');
      const knock = (host, port) => new Promise((resolve) => {
        const socket = connect({ host, port, timeout: 3000 });
        const end = (what) => { socket.destroy(); resolve(what); };
        socket.on('connect', () => end('open')).on('timeout', () => end('closed'));
        socket.on('error', () => end('closed'));
      });
      (async () => {
        const found = [];
        for (const host of ['rcm-keys', '${address}']) {
          for (const port of [4200, 4100]) found.push(await knock(host, port));
        }
        console.log(found.join());
      })();`;
    const from = (network: string): string =>
      works(once([`--network=${network}`], images.application, ['node', '--eval', knocks]));
    assert.equal(from(shared), 'closed,closed,closed,closed\n');
    assert.equal(from(`${project.name}_door`), 'open,closed,open,closed\n');
    assert.equal(answered('rcm-keys', '/healthz'), '200');

    // This computer is the host of every container, and reaches the address of each. The health
    // is not there, and at the door nothing is said to it without a certificate.
    assert.equal(await isOpen(address, 4100), false);
    const said = await new Promise<string>((resolved) => {
      let text = '';
      const socket = connectSecurely({
        ...{ host: address, port: 4200, timeout: 5000, servername: 'rcm-keys' },
        // It looks at what is said to anybody at all.
        rejectUnauthorized: false,
      });
      socket.on('secureConnect', () => {
        socket.write('GET /healthz HTTP/1.1\r\nHost: rcm-keys\r\n\r\n');
      });
      socket.on('data', (chunk: Buffer) => (text += chunk.toString()));
      socket.on('timeout', () => socket.destroy()).on('error', () => undefined);
      socket.on('close', () => {
        resolved(text);
      });
    });
    assert.equal(said, '');
  },
);

test('key stack: the limits hold on the container that runs [LD-190, NFR-SEC]', limit, (t) => {
  const container = project.of('rcm-keys');
  const megabyte = 1024 ** 2;
  const { Memory, MemorySwap, Ulimits, NanoCpus, PidsLimit, ...host } = JSON.parse(
    inspected(container, '{{json .HostConfig}}'),
  ) as Record<string, unknown>;
  assert.deepEqual(
    { Memory, MemorySwap, Ulimits, NanoCpus, PidsLimit },
    {
      Memory: 192 * megabyte,
      MemorySwap: 192 * megabyte,
      Ulimits: [{ Name: 'core', Hard: 0, Soft: 0 }],
      NanoCpus: 250_000_000,
      PidsLimit: 100,
    },
  );
  assert.deepEqual([host.ReadonlyRootfs, host.CapDrop, host.CapAdd], [true, ['ALL'], null]);

  // And so the kernel holds its first process.
  const within = (words: string): string => run(['exec', container, 'sh', '-c', words]).trim();
  const status = within('cat /proc/1/status');
  assert.match(status, /^Uid:(\t1105){4}$/m);
  assert.match(status, /^Gid:(\t1105){4}$/m);
  for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
    assert.match(status, new RegExp(`^${set}:\\t0+$`, 'm'));
  }
  assert.match(status, /^NoNewPrivs:\t1$/m);
  assert.match(within('cat /proc/1/limits'), /^Max core file size +0 +0 +bytes/m);
  assert.equal(within('ulimit -c'), '0');
  // The older form of the kernel's groups counts swap with the memory, the newer beside it.
  const groups = '/sys/fs/cgroup';
  const swap = within(
    `cat ${groups}/memory.swap.max 2>/dev/null || cat ${groups}/memory/memory.memsw.limit_in_bytes`,
  );
  assert.ok(swap === '0' || Number(swap) === 192 * megabyte, swap);
  const open = "find / -not -path '/proc/*' -type d -writable 2>/dev/null | sort";
  assert.equal(within(open), '/dev/mqueue\n/dev/shm');
  const shared = within('stat --file-system --format="%b %S" /dev/shm').split(' ').map(Number);
  assert.equal((shared[0] ?? 0) * (shared[1] ?? 0), megabyte);

  const [share = '', used = ''] = run([
    ...['stats', '--no-stream', '--format={{.MemPerc}}|{{.MemUsage}}', container],
  ]).split('|');
  t.diagnostic(`the memory of the key service at work: ${used.trim()}`);
  assert.ok(Number.parseFloat(share) > 0 && Number.parseFloat(share) < 80, used);
});

test(
  'key stack: the server is ready with the key service stopped, gone or unready [LD-190]',
  limit,
  async () => {
    works(compose('stop', 'rcm-keys'));
    assert.ok(isReady('rcm-api'));
    keepLogs();
    // A server that starts meanwhile does not wait for it either.
    works(compose('rm', '--force', 'rcm-keys'));
    works(compose('up', '--detach', '--wait', '--force-recreate', 'rcm-api'));
    await serverIsReady();
    const { status } = attempted(['container', 'inspect', project.of('rcm-keys')]);
    assert.notEqual(status, 0, 'the server brought it back');

    // Up, and its database is away.
    const rename = (from: string, to: string): string =>
      run(sql('postgres', `ALTER DATABASE ${from} RENAME TO ${to}`));
    run(sql('postgres', endConnections));
    rename('rcm_keys', 'rcm_elsewhere');
    works(compose('up', '--detach', '--wait', ...served));
    assert.equal(answered('rcm-keys', '/readyz'), '503');
    assert.ok(isReady('rcm-api') && isHealthy(project.of('rcm-api')));
    rename('rcm_elsewhere', 'rcm_keys');
    await keysAreReady();
    assert.equal(restartsOf('rcm-keys'), 0);
    assert.deepEqual(serverAsks([fetching]), [leaves]);
  },
);

test(
  'key stack: told to stop, it answers the call that runs and ends inside its time [LD-190, NFR-AVL]',
  limit,
  async (t) => {
    // The service waits 2 seconds for a lock, which a busy computer needs before it has stopped
    // it. Here it waits longer, from the next connection of the pooler on.
    const patience = (milliseconds: number): void => {
      run(sql('postgres', `ALTER ROLE rcm_key_service SET lock_timeout = ${String(milliseconds)}`));
      run(sql('postgres', endConnections));
    };
    patience(4500);
    await until('it has a connection again', 30, () => {
      const [found] = serverAsks([fetching]) as [Leaves];
      return found.ok;
    });
    const holds = 'BEGIN; LOCK TABLE keys.leaf_key; SELECT pg_sleep(3); COMMIT';
    run(sql('rcm_keys', holds).toSpliced(1, 0, '--detach'));
    const isThere = (what: string): boolean =>
      run(sql('rcm_keys', `SELECT count(*) FROM pg_stat_activity WHERE ${what}`)).trim() === '1';
    await until('the table is held', 10, () => isThere("wait_event = 'PgSleep'"));
    // To a file in memory, and of the answer only whether it holds the keys.
    const script = asks(identity, 'client', [fetching]).replace(
      'console.log(JSON.stringify(answers))',
      "require('node:fs').writeFileSync('/tmp/answer', String(answers[0].ok ?? answers[0]))",
    );
    run(['exec', '--detach', project.of('rcm-api'), 'node', '--eval', script]);
    await until('the call waits', 10, () =>
      isThere("wait_event_type = 'Lock' AND usename = 'rcm_key_service'"),
    );
    const began = Date.now();
    run(['stop', project.of('rcm-keys')]);
    const seconds = (Date.now() - began) / 1000;
    t.diagnostic(`the key service stopped in ${String(seconds)} s, with a call`);
    assert.ok(seconds > 0.5 && seconds < 9, String(seconds));
    assert.equal(stateOf('rcm-keys'), 'exited 0');
    assert.equal(run(['exec', project.of('rcm-api'), 'cat', '/tmp/answer']), 'true');
    assert.match(logOf(project.of('rcm-keys')), /"code":"service\.stop"/);
    patience(2000);
    works(compose('up', '--detach', '--wait', ...served));
    await keysAreReady();
  },
);

test(
  'key stack: after a restart of the pooler, and of all, the same keys are given again [LD-190]',
  limit,
  async () => {
    const root = sumOfRoot();
    works(compose('restart', '--no-deps', 'rcm-pooler'));
    await until('the keys are given', 60, () => {
      const [found] = serverAsks([fetching]) as [Leaves];
      return found.ok;
    });
    assert.deepEqual(serverAsks([fetching]), [leaves]);
    assert.equal(restartsOf('rcm-keys'), 0);

    keepLogs();
    works(compose('down'));
    works(compose('up', '--detach', '--wait', ...served));
    await keysAreReady();
    assert.equal(sumOfRoot(), root);
    assert.deepEqual(serverAsks([fetching]), [leaves]);
  },
);

test(
  'key stack: no log of any container holds a key or the root [LD-190, NFR-SEC-03]',
  limit,
  () => {
    keepLogs();
    const all = Buffer.concat(logs);
    assert.ok(all.includes(String(firm)), 'the control: these are the logs of the calls');
    assert.ok(all.includes('root: made'), 'the control: and what the commands said');
    const line = works(overRoot('1105', ['cat', `${place}/root.key`])).trim();
    const secrets = [
      Buffer.from(line.slice(2), 'hex'),
      ...[leaves.data, leaves.hash].flatMap(({ keys }) =>
        keys.map(({ key }) => Buffer.from(key, 'base64')),
      ),
    ];
    assert.deepEqual(
      secrets.map(({ length }) => length),
      [32, 32, 32],
    );
    assert.ok(hidden.length > 2);
    for (const secret of [...secrets, ...hidden]) {
      const hex = secret.toString('hex');
      for (const form of [
        ...[secret, hex, hex.toUpperCase()],
        ...[secret.toString('base64').slice(0, 42), secret.toString('base64url').slice(0, 42)],
      ]) {
        assert.ok(!all.includes(form), 'a key is in a log');
      }
    }
  },
);

test(
  'key stack: with new certificates it and the server need a restart, and until then a call is refused and nothing breaks [LD-190]',
  limit,
  async () => {
    // The words of the file, and the one more of a renewal.
    const { services } = JSON.parse(
      works(compose('--profile=release', 'config', '--format=json')),
    ) as { services: Record<string, { command: string[] }> };
    const words = services['rcm-certificates']?.command ?? [];
    assert.match(works(release('certificates', ...words, '--replace')), /^made /);
    const ends = ['rcm-certificates', '--ends', inside.certificates];
    assert.match(
      works(release('certificates', ...ends, ...words.slice(words.indexOf('--key-door-names')))),
      /keys\/server\.crt\n\S+ id_api\/client\.crt\n$/,
    );

    // The folders of the running containers are of the old set, which is gone. A caller of the
    // new one and the door of the old one do not know each other's authority.
    const unknown = /SELF_SIGNED|UNABLE_TO|SIGNATURE|ERR_SSL_/;
    assert.match(String(strangerAsks(1000, 'id_api')[0]), unknown);
    assert.match(String(serverAsks([fetching])[0]), unknown);
    assert.equal(answered('rcm-keys', '/healthz'), '200');
    assert.equal(stateOf('rcm-keys'), 'running 0');
    works(compose('restart', 'rcm-pooler', 'rcm-api', 'rcm-keys'));
    await keysAreReady();
    await serverIsReady();
    assert.deepEqual(serverAsks([fetching]), [leaves]);
    assert.deepEqual(strangerAsks(1000, 'id_api'), [leaves]);
  },
);

test(
  'key stack: under another root it ends with 3, is tried again ever more slowly, and is back with its own [LD-190]',
  limit,
  async (t) => {
    const kept = `--volume=${makeVolume('kept')}:/kept`;
    works(compose('stop', 'rcm-keys'));
    works(overRoot('root', ['mv', `${place}/root.key`, '/kept/'], kept));
    assert.equal(works(release('keyroot')), 'root: made\n');
    const init = release('keyinit');
    assert.deepEqual(
      [init.status, init.stdout],
      [3, 'init: this root does not open the key that is there\n'],
    );

    works(compose('start', 'rcm-keys'));
    /** When each run said that this root is of another database, by the clock of Docker. */
    const runs = (): number[] => {
      const { stdout, stderr } = attempted(['logs', '--timestamps', project.of('rcm-keys')]);
      return (stdout + stderr)
        .split('\n')
        .filter((line) => line.includes('"code":"keys.no_root","reason":"another_database"'))
        .map((line) => Date.parse(line.split(' ')[0] ?? ''));
    };
    await until('it was tried again five times', 60, () => runs().length > 5);
    // Docker waits 0.1 s, and twice as long each time, up to a minute.
    const waits = runs()
      .slice(0, 6)
      .map((time, index, all) => time - (all[index - 1] ?? time))
      .slice(1);
    t.diagnostic(`between the runs under another root: ${waits.join(', ')} ms`);
    waits.forEach((wait, index) => {
      assert.ok(wait >= 100 * 2 ** index, `${String(index)}: ${String(wait)} ms`);
    });
    await until('it has ended again', 30, () => /^\w+ 3$/.test(stateOf('rcm-keys')));
    assert.equal(typeof serverAsks([fetching])[0], 'string', 'nobody answers');
    assert.ok(isReady('rcm-api'));

    works(overRoot('root', ['mv', '--force', '/kept/root.key', `${place}/`], kept));
    works(compose('restart', 'rcm-keys'));
    await keysAreReady();
    assert.deepEqual(serverAsks([fetching, { operation: 'firm.create', firm: other }]), [
      leaves,
      { ok: true },
    ]);
  },
);
