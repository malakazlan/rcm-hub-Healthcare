import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { inspect } from 'node:util';
import { createLogger } from '@rcm/logger';
import { createApp } from './app.ts';
import { settingsOf } from './settings.ts';

const top = mkdtempSync(join(tmpdir(), 'rcm-settings-'));
after(() => {
  rmSync(top, { recursive: true, force: true });
});

/** The error that an environment is refused with. */
function refusedWith(env: NodeJS.ProcessEnv): Error & { code?: unknown } {
  try {
    settingsOf(env);
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  return assert.fail('it was not refused');
}

test('settings: without any, the server is for this computer only and has no database [NFR-OPS]', () => {
  assert.deepEqual(settingsOf({}), {
    port: 4100,
    host: '127.0.0.1',
    build: 'dev',
    database: null,
    connections: 60,
    files: null,
    downloads: null,
    pages: null,
    profile: 'dev',
    acceptedHashes: null,
    keys: null,
    sessions: null,
    resolver: null,
    proxyHops: 0,
  });
});

test('settings: what is set is taken as it is [NFR-OPS]', () => {
  const url = 'postgresql://rcm_application@pooler.internal:6432/rcm?sslmode=verify-full';
  assert.deepEqual(
    settingsOf({
      PORT: '65535',
      LISTEN_HOST: '::',
      BUILD: '0123abc',
      RCM_DATABASE_URL: url,
      RCM_DATABASE_CONNECTIONS: '7',
    }),
    {
      ...{ port: 65_535, host: '::', build: '0123abc', database: url, connections: 7 },
      ...{
        files: null,
        downloads: null,
        pages: null,
        profile: 'dev',
        acceptedHashes: null,
        keys: null,
      },
      ...{ sessions: null, resolver: null, proxyHops: 0 },
    },
  );
  for (const host of ['0.0.0.0', '10.1.2.3', '::1', 'fd00::1']) {
    assert.equal(settingsOf({ LISTEN_HOST: host }).host, host);
  }
  assert.equal(settingsOf({ PORT: '1' }).port, 1);
  assert.equal(settingsOf({ BUILD: 'a'.repeat(40) }).build, 'a'.repeat(40));
  for (const connections of [1, 60]) {
    const RCM_DATABASE_CONNECTIONS = String(connections);
    assert.equal(settingsOf({ RCM_DATABASE_CONNECTIONS }).connections, connections);
  }
  for (const address of ['postgres://a@b/c', 'postgres://a:p%40ss@[::1]:1/c']) {
    assert.equal(settingsOf({ RCM_DATABASE_URL: address }).database, address);
  }
});

test('settings: each that is wrong is refused by its code and its name, never its value [NFR-OPS, NFR-SEC-03]', () => {
  const password = randomBytes(12).toString('hex');
  const wrong: Record<string, [code: string, values: string[]]> = {
    PORT: ['setting.port', ['', '0', '65536', '-1', '80.5', '4100 ', '0x50', '1e3', 'http']],
    LISTEN_HOST: [
      'setting.listen_host',
      ['', 'localhost', '*', '127.0.0.1:80', '[::1]', '256.0.0.1', 'pooler.internal'],
    ],
    // As the log would drop it.
    BUILD: ['setting.build', ['', 'v1.2', 'abc123', 'ABC1234', 'a'.repeat(41), 'dev\n', '0123abg']],
    RCM_DATABASE_URL: [
      'setting.database_url',
      [
        '',
        password,
        `mysql://rcm:${password}@pooler/rcm`,
        `http://rcm:${password}@pooler/rcm`,
        `postgres://${password}`,
        `postgres://:${password}@pooler/rcm`,
        `postgres://rcm:${password}@pooler`,
        `postgres://rcm:${password}@pooler/`,
        `postgres://rcm:${password}@pooler:port/rcm`,
        `postgres://rcm:${password}@/rcm`,
        `postgres://rcm:${password}%e9@pooler/rcm`,
        `postgres://rcm%e9:${password}@pooler/rcm`,
        `postgres://rcm:${password}@pooler/rcm%e9`,
        // What the check would trim or drop, and the driver would not.
        ...[' ', '\t', '\n', '\r', '\0', '\u001f', '\u007f', '\u00a0', '\u2028'].flatMap((mark) => [
          `${mark}postgres://rcm:${password}@pooler/rcm`,
          `postgres://rcm:${password}@pooler/rcm${mark}`,
          `postgres://rcm:${password}${mark}@pooler/rcm`,
          `postgres://rcm:${password}@pooler/r${mark}cm`,
        ]),
      ],
    ],
    RCM_DATABASE_CONNECTIONS: [
      'setting.database_connections',
      ['', '0', '61', '-1', '1.5', '10 ', 'ten', '1e1', '0x1'],
    ],
    RCM_PROXY_HOPS: ['setting.rcm_proxy_hops', ['', '4', '-1', 'x', '1.0', ' 1', '01', '10']],
  };
  for (const [name, [code, values]] of Object.entries(wrong)) {
    for (const value of values) {
      const error = refusedWith({ [name]: value });
      assert.equal(error.code, code, `${name}=${JSON.stringify(value)}`);
      const all = [error.message, String(error.stack), JSON.stringify(error)].join('\n');
      assert.ok(error.message.includes(name), error.message);
      assert.equal(error.cause, undefined);
      assert.deepEqual(Object.keys(error), ['code']);
      assert.equal(all.includes(password), false, name);
      // The same sentence whatever the value: it can hold none of it.
      assert.equal(error.message, refusedWith({ [name]: '' }).message);
    }
  }
});

/** What an environment is refused with: the code, and the sentence, which holds no value. */
function toldOf(env: Record<string, string>): [code: unknown, message: string] {
  const error = refusedWith(env);
  const all = [error.message, String(error.stack), JSON.stringify(error)].join('\n');
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), ['code']);
  for (const value of Object.values(env)) {
    // The two profiles that the sentences name themselves.
    if (['', 'real', 'start', 'dev'].includes(value)) continue;
    assert.equal(all.includes(value), false, 'a value was told');
  }
  assert.equal(error.message.includes(top), false, 'a path was told');
  return [error.code, error.message];
}
const folder = (...parts: string[]): string => {
  const path = join(top, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const file = (name: string, text: string | Uint8Array): string => {
  const path = join(top, name);
  writeFileSync(path, text);
  return path;
};

test('settings: the two directories of the files are both there, or neither is [LD-F-15]', () => {
  const [store, quarantine] = [folder('both', 'store'), folder('both', 'quarantine')];
  assert.deepEqual(settingsOf({ RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine }).files, {
    store,
    quarantine,
  });
  const missing = (name: string): unknown[] => [
    'setting.file_dirs',
    `set ${name} too: files need a store and a quarantine`,
  ];
  assert.deepEqual(toldOf({ RCM_FILE_STORE_DIR: store }), missing('RCM_UPLOAD_DIR'));
  assert.deepEqual(toldOf({ RCM_UPLOAD_DIR: quarantine }), missing('RCM_FILE_STORE_DIR'));
});

test('settings: a directory of the files is one that is there and can be written [LD-F-15]', () => {
  const good = { RCM_FILE_STORE_DIR: folder('one', 'a'), RCM_UPLOAD_DIR: folder('one', 'b') };
  for (const name of ['RCM_FILE_STORE_DIR', 'RCM_UPLOAD_DIR'] as const) {
    for (const wrong of [
      '',
      relative(process.cwd(), folder('one', 'c')),
      join(top, 'nowhere'),
      file('a-file', 'no directory'),
      `${top}/one\0`,
    ]) {
      assert.deepEqual(toldOf({ ...good, [name]: wrong }), [
        'setting.file_dirs',
        `set ${name} to the absolute path of a directory that is there and can be written`,
      ]);
    }
  }
});

test(
  'settings: a directory that cannot be written refuses the start [LD-F-15]',
  { skip: process.getuid?.() === 0 && 'root writes everywhere' },
  () => {
    const [store, closed] = [folder('closed', 'a'), folder('closed', 'b')];
    // Neither one that takes no new name, nor one whose names cannot be reached.
    for (const mode of [0o500, 0o200]) {
      chmodSync(closed, mode);
      const [code, message] = toldOf({ RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: closed });
      assert.equal(code, 'setting.file_dirs');
      assert.match(message, /RCM_UPLOAD_DIR/);
    }
    chmodSync(closed, 0o300);
    const env = { RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: closed };
    assert.equal(settingsOf(env).files?.quarantine, closed);
    // A directory that cannot be listed cannot be removed either, when the file ends.
    chmodSync(closed, 0o700);
  },
);

test('settings: a quarantine inside the store, or a store inside the quarantine, refuses the start; no route serves a path under either [SR-P4-020]', async () => {
  const [outer, inner] = [folder('in'), folder('in', 'deep', 'er')];
  const [link, linkInside] = [join(top, 'link'), join(top, 'link-inside')];
  symlinkSync(outer, link);
  symlinkSync(inner, linkInside);
  for (const [store, quarantine] of [
    [outer, outer],
    [outer, `${outer}/`],
    [outer, inner],
    [inner, outer],
    [link, outer],
    [link, inner],
    [inner, link],
    [outer, linkInside],
    [linkInside, outer],
    // Two dots at the start of a name are no way out.
    [outer, folder('in', '..name')],
  ] as const) {
    assert.deepEqual(
      toldOf({ RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine }),
      [
        'setting.file_dirs',
        'set RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR to two directories, neither inside the other',
      ],
      `${relative(top, store)} ${relative(top, quarantine)}`,
    );
  }
  // Beside each other, also where one name begins with the other; a link is used as given.
  const [a, ab] = [folder('beside', 'a'), folder('beside', 'ab')];
  const linked = join(top, 'linked');
  symlinkSync(a, linked);
  for (const [store, quarantine] of [
    [a, ab],
    [ab, a],
    [linked, ab],
  ] as const) {
    const env = { RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine };
    assert.deepEqual(settingsOf(env).files, { store, quarantine });
  }

  // All that is served: no address here names a directory or a file in one.
  const log = createLogger({ service: 'api', build: 'dev' }, () => undefined);
  const dispatch = (): Promise<never> => assert.fail('it was dispatched');
  const app = createApp(log, 'dev', { operations: { dispatch, tokenOf: () => 'a token' } });
  await app.ready();
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const served = app.printRoutes({ commonPrefix: false }).match(/\/.*?(?= \()/g);
  assert.deepEqual(served?.sort(), [
    '/api/op/:name(^.+$)',
    `/api/upload/:practice(^${uuid}$)/:upload(^${uuid}$)/:offset(^\\d{1,9}$)`,
    '/healthz',
    '/readyz',
  ]);
  const chunks = 'c0000000-0000-7000-8000-000000000001.chunks';
  for (const path of [chunks, `quarantine/${chunks}`, `api/upload/${chunks}`, outer.slice(1)]) {
    for (const url of [`/${path}`, `/..%2f${path}`, `/%2e%2e/${path}`]) {
      assert.equal((await app.inject(url)).statusCode, 404, 'a path is served');
    }
  }
});

test('settings: the directory of downloads is of nobody else, apart from both others, and only beside them [FR-P4-081, SR-P4-020]', () => {
  const [store, quarantine] = [folder('down', 'store'), folder('down', 'quarantine')];
  const both = { RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine };
  const downloads = folder('down', 'loads');
  chmodSync(downloads, 0o700);
  assert.equal(settingsOf({ ...both, RCM_DOWNLOAD_DIR: downloads }).downloads, downloads);
  assert.equal(settingsOf(both).downloads, null);

  const alone =
    'RCM_DOWNLOAD_DIR is read beside RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR: set them too';
  assert.deepEqual(toldOf({ RCM_DOWNLOAD_DIR: downloads }), ['setting.download_dir', alone]);
  const form =
    'set RCM_DOWNLOAD_DIR to the absolute path of a directory that is there, can be written and is closed to others (0700)';
  for (const wrong of ['', relative(process.cwd(), downloads), join(top, 'nowhere')]) {
    assert.deepEqual(toldOf({ ...both, RCM_DOWNLOAD_DIR: wrong }), ['setting.download_dir', form]);
  }
  const open = folder('down', 'open');
  for (const mode of [0o750, 0o701, 0o704, 0o755]) {
    chmodSync(open, mode);
    assert.deepEqual(toldOf({ ...both, RCM_DOWNLOAD_DIR: open }), ['setting.download_dir', form]);
  }
  const inner = [folder('down', 'store', 'in'), folder('down', 'quarantine', 'in')];
  const link = join(top, 'down', 'link');
  symlinkSync(store, link);
  for (const path of [store, quarantine, ...inner, top]) chmodSync(path, 0o700);
  for (const near of [store, quarantine, ...inner, link, folder('down')]) {
    if (near === folder('down')) chmodSync(near, 0o700);
    assert.deepEqual(toldOf({ ...both, RCM_DOWNLOAD_DIR: near }), [
      'setting.download_dir',
      'set RCM_DOWNLOAD_DIR to a directory of its own, neither inside nor around the store or the quarantine',
    ]);
  }
});

test('settings: the pictures of pages have a cache and a child, each directory closed to others and apart from all [FR-P4-082, FR-P4-085, SR-P4-020]', () => {
  const closed = (...names: string[]): string => {
    const path = folder('pages', ...names);
    chmodSync(path, 0o700);
    return path;
  };
  const [store, quarantine, downloads, cache, runs] = [
    ...[closed('store'), closed('quarantine'), closed('loads'), closed('cache'), closed('runs')],
  ] as [string, string, string, string, string];
  const [venv, code, home] = [closed('venv'), closed('code'), closed('home')];
  const [real, interpreter] = [join(folder('pages', 'home', 'bin'), 'python3'), 'bin/python'];
  writeFileSync(real, '', { mode: 0o700 });
  folder('pages', 'venv', 'bin');
  symlinkSync(real, join(venv, interpreter));
  writeFileSync(join(code, '__main__.py'), '');
  const files = {
    ...{ RCM_FILE_STORE_DIR: store, RCM_UPLOAD_DIR: quarantine, RCM_DOWNLOAD_DIR: downloads },
  };
  const own = {
    ...{ RCM_PAGE_CACHE_DIR: cache, RCM_PAGE_CACHE_BYTES: '104857600', RCM_SANDBOX_DIR: runs },
    ...{ RCM_PAGE_DRAW_VENV: venv, RCM_PAGE_DRAW_CODE: code },
  };
  const good = { ...files, ...own };
  assert.deepEqual(settingsOf(good).pages, {
    ...{ cache, cacheBytes: 104_857_600, sandboxRoot: runs },
    child: {
      program: [join(venv, interpreter), '-I', '-S', '-B', code],
      code: [home, venv, code],
    },
  });
  const most = { ...good, RCM_PAGE_CACHE_BYTES: '1099511627776' };
  assert.equal(settingsOf(most).pages?.cacheBytes, 1_099_511_627_776);
  // Without the cache nothing of the rest is asked for or looked at.
  const none = { ...good, RCM_PAGE_CACHE_DIR: undefined, RCM_SANDBOX_DIR: 'nowhere' };
  assert.equal(settingsOf(none).pages, null);

  assert.deepEqual(toldOf(own), [
    'setting.rcm_page_cache_dir',
    'RCM_PAGE_CACHE_DIR is read beside RCM_FILE_STORE_DIR and RCM_UPLOAD_DIR: set them too',
  ]);
  for (const name of Object.keys(own).slice(1)) {
    assert.deepEqual(toldOf({ ...good, [name]: undefined }), [
      `setting.${name.toLowerCase()}`,
      `set ${name} too: pages are shown with all of it`,
    ]);
  }
  for (const bytes of ['', '104857599', '1099511627777', '1e9', '0x7000000', '104857600.5', '-1']) {
    assert.deepEqual(toldOf({ ...good, RCM_PAGE_CACHE_BYTES: bytes }), [
      'setting.rcm_page_cache_bytes',
      'set RCM_PAGE_CACHE_BYTES to a number from 104857600 to 1099511627776',
    ]);
  }
  const open = folder('pages', 'open');
  chmodSync(open, 0o750);
  for (const name of ['RCM_PAGE_CACHE_DIR', 'RCM_SANDBOX_DIR']) {
    const setting = `setting.${name.toLowerCase()}`;
    for (const wrong of ['', relative(process.cwd(), cache), join(top, 'nowhere'), open]) {
      assert.deepEqual(toldOf({ ...good, [name]: wrong }), [
        setting,
        `set ${name} to the absolute path of a directory that is there, can be written and is closed to others (0700)`,
      ]);
    }
    const inner = ['store', 'quarantine', 'loads'].map((of) => closed(of, 'in'));
    for (const near of [store, quarantine, downloads, ...inner, closed()]) {
      assert.deepEqual(
        toldOf({ ...good, [name]: near }),
        [setting, `set ${name} to a directory of its own, neither inside nor around another`],
        relative(top, near),
      );
    }
  }
  for (const [first, second] of [
    [cache, cache],
    [cache, closed('cache', 'in')],
    [closed('runs', 'in'), runs],
  ] as const) {
    const both = { RCM_PAGE_CACHE_DIR: first, RCM_SANDBOX_DIR: second };
    assert.equal(toldOf({ ...good, ...both })[0], 'setting.rcm_sandbox_dir');
  }
  // Neither a path that is not whole, nor a folder without the program in it.
  for (const [name, path, told] of [
    ['RCM_PAGE_DRAW_VENV', venv, 'the whole path of an environment that `uv sync --locked` made'],
    ['RCM_PAGE_DRAW_CODE', code, 'the whole path of the folder of the program that draws pages'],
  ] as const) {
    for (const wrong of ['', relative(process.cwd(), path), join(top, 'nowhere'), cache]) {
      assert.deepEqual(toldOf({ ...good, [name]: wrong }), [
        `setting.${name.toLowerCase()}`,
        `set ${name} to ${told}`,
      ]);
    }
  }
  chmodSync(real, 0o600);
  assert.equal(toldOf(good)[0], 'setting.rcm_page_draw_venv');
});

/** What the lines of a list are: the SHA-256 of an invented text, in hexadecimal letters. */
const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const [one, two, three] = [hashOf('one'), hashOf('two'), hashOf('three')];

test('settings: under RCM_PROFILE=start the accepted list is read, and a missing or malformed list refuses the start [LD-F-8]', () => {
  const listed = (text: string | Uint8Array): Record<string, string> => ({
    RCM_PROFILE: 'start',
    RCM_ACCEPTED_FILES: file('list', text),
  });
  const { profile, acceptedHashes } = settingsOf(
    listed(`# three files\n${one}\n\n${two}\n#${two}\n${three}\n`),
  );
  assert.equal(profile, 'start');
  assert.deepEqual(acceptedHashes, new Set([one, two, three]));
  assert.deepEqual(settingsOf(listed(one)).acceptedHashes, new Set([one]));
  // An empty list accepts nothing, which is not the same as no list.
  for (const nothing of ['', '\n', '# none\n']) {
    assert.deepEqual(settingsOf(listed(nothing)).acceptedHashes, new Set());
  }

  for (const wrong of [
    one.slice(1),
    `${one}0`,
    one.toUpperCase(),
    `${one} `,
    ` ${one}`,
    `${one}\r`,
    ` # ${one}`,
    `${one},${two}`,
    'g'.repeat(64),
  ]) {
    const [code, message] = toldOf(listed(`${two}\n\n${wrong}\n${three}`));
    assert.deepEqual(
      [code, message],
      ['setting.accepted_files', 'RCM_ACCEPTED_FILES: line 3 is not a SHA-256 in hex'],
    );
  }

  const noList = [
    'setting.accepted_files',
    'set RCM_ACCEPTED_FILES to the absolute path of the list of accepted files',
  ];
  assert.deepEqual(toldOf({ RCM_PROFILE: 'start' }), noList);
  const good = file('list', one);
  for (const path of ['', relative(process.cwd(), good), join(top, 'no-list'), top]) {
    assert.deepEqual(toldOf({ RCM_PROFILE: 'start', RCM_ACCEPTED_FILES: path }), noList);
  }
});

test('settings: the profile is dev or start, and a list that nobody reads is refused [LD-F-8, LD-F-15]', () => {
  assert.equal(settingsOf({}).profile, 'dev');
  assert.equal(settingsOf({ RCM_PROFILE: 'dev' }).profile, 'dev');
  const list = file('list', one);
  for (const more of [{}, { RCM_PROFILE: 'dev' }]) {
    assert.deepEqual(toldOf({ ...more, RCM_ACCEPTED_FILES: list }), [
      'setting.accepted_files',
      'RCM_ACCEPTED_FILES is read under RCM_PROFILE=start alone: take it away',
    ]);
  }
  assert.deepEqual(toldOf({ RCM_PROFILE: 'real', RCM_ACCEPTED_FILES: list }), [
    'setting.profile',
    'RCM_PROFILE: real needs the signed gate record, which does not exist yet',
  ]);
  for (const profile of ['', 'demo', 'Start', 'start ', 'toString']) {
    assert.deepEqual(toldOf({ RCM_PROFILE: profile }), [
      'setting.profile',
      'set RCM_PROFILE to dev or start',
    ]);
  }
});

const address = 'https://rcm-keys:4200';
/** Where nothing is: a server starts all the same, and has its keys as soon as they are there. */
const ofKeys = {
  RCM_KEYS_URL: address,
  RCM_KEYS_CERTIFICATE: '/run/nowhere/client.crt',
  RCM_KEYS_KEY: '/run/nowhere/client.key',
  RCM_KEYS_AUTHORITY: '/run/nowhere/authority.crt',
};
type NameOfKeys = keyof typeof ofKeys;
const namesOfKeys = Object.keys(ofKeys) as NameOfKeys[];

test('settings: the four of the key service are all there, or none is [LD-208]', () => {
  assert.deepEqual(settingsOf(ofKeys).keys, {
    address: 'rcm-keys:4200',
    serverName: 'rcm-keys',
    certificate: '/run/nowhere/client.crt',
    key: '/run/nowhere/client.key',
    authority: '/run/nowhere/authority.crt',
  });
  // Every other choice of them, the first that is missing named.
  for (let choice = 1; choice < 15; choice += 1) {
    const chosen = namesOfKeys.filter((_, at) => (choice >> at) % 2 === 1);
    const env = Object.fromEntries(chosen.map((name) => [name, ofKeys[name]]));
    const [missing = ''] = namesOfKeys.filter((name) => !chosen.includes(name));
    assert.deepEqual(
      toldOf(env),
      [`setting.${missing.toLowerCase()}`, `set ${missing} too: the key service needs all four`],
      chosen.join(),
    );
  }
});

test('settings: the address of the key service is https, a name and a port, and the files have whole paths [LD-208]', () => {
  for (const [url, wanted] of [
    ['https://localhost:1', 'localhost:1'],
    ['https://keys-2.internal:65535', 'keys-2.internal:65535'],
  ] as const) {
    assert.equal(settingsOf({ ...ofKeys, RCM_KEYS_URL: url }).keys?.address, wanted);
  }
  const wrongUrls = [
    ...['', 'rcm-keys:4200', 'rcm-keys', 'http://rcm-keys:4200', 'HTTPS://rcm-keys:4200'],
    ...['https://rcm-keys', 'https://rcm-keys:', 'https://rcm-keys:0', 'https://rcm-keys:04200'],
    ...['https://rcm-keys:65536', 'https://rcm-keys:4200/', 'https://rcm-keys:4200/v1'],
    ...['https://rcm-keys:4200?a', 'https://rcm-keys:4200#a', 'https://a@rcm-keys:4200'],
    ...[
      'https://:4200',
      'https://rcm keys:4200',
      ' https://rcm-keys:4200',
      'https://rcm-keys:4200\n',
    ],
    ...['https://-:1', 'https://a..b:1', 'https://.a:1', 'https://a.:1', 'https://a_b:1'],
    // The certificate of the door is of a name, and an address has none.
    ...['https://127.0.0.1:4200', 'https://[::1]:4200', 'https://2130706433:4200'],
  ];
  for (const url of wrongUrls) {
    assert.deepEqual(
      toldOf({ ...ofKeys, RCM_KEYS_URL: url }),
      ['setting.rcm_keys_url', 'set RCM_KEYS_URL to https://, a name and a port, and no more'],
      JSON.stringify(url),
    );
  }
  for (const name of namesOfKeys.slice(1)) {
    for (const path of ['', 'client.crt', './client.crt', '/run/a\nb', '/run/a\0']) {
      assert.deepEqual(
        toldOf({ ...ofKeys, [name]: path }),
        [`setting.${name.toLowerCase()}`, `set ${name} to the whole path of a file`],
        JSON.stringify(path),
      );
    }
  }
});

test('settings: a variable that could undo the authority of the key service refuses the start with it [LD-208]', () => {
  for (const name of ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
    for (const value of ['', 'false', '/run/nowhere/other.crt']) {
      const [code, message] = toldOf({ ...ofKeys, [name]: value });
      assert.equal(code, `setting.${name.toLowerCase()}`);
      assert.equal(message, `take ${name} away: the key service is believed by its own authority`);
      // Without the key service nobody minds it, as before.
      assert.equal(settingsOf({ [name]: value }).keys, null);
    }
  }
});

const ours = 'https://hub.invented.example';
/** The bytes of a secret, plainly invented. */
const bytes = 'k'.repeat(32);
let made = 0;
/** A file of a secret, with a name of its own, as the certificates' step leaves it. */
const secretFile = (text = bytes, mode = 0o400): string => {
  const path = file(`proof-${String((made += 1))}`, text);
  chmodSync(path, mode);
  return path;
};

/** The address of the resolver as a deployment gives it, with files that are there. */
const resolverAt = (user: string, more = ''): string =>
  `postgres://${user}@pooler/rcm?sslmode=verify-full&sslrootcert=/dev/null&sslcert=/dev/null&sslkey=/dev/null${more}`;
const resolver = { RCM_RESOLVE_DATABASE_URL: resolverAt('rcm_resolve') };

test('settings: with sessions on the address of the resolver is asked for, and without them it is not used [SR-P2-020, LD-216]', () => {
  const on = { RCM_ORIGIN: ours, RCM_PROOF_SECRET_FILE: secretFile() };
  const code = 'setting.rcm_resolve_database_url';
  const address = resolver.RCM_RESOLVE_DATABASE_URL;
  assert.deepEqual(settingsOf({ ...on, ...resolver }).resolver, { address, connections: 5 });
  for (const wrong of [
    undefined,
    '',
    resolverAt('rcm_application'),
    resolverAt('rcm_resolve:invented'),
    resolverAt('rcm_resolve', '&user=rcm_application'),
    address.replace('verify-full', 'require'),
    address.replace('sslkey=/dev/null', 'sslkey=/dev/null/none'),
    'postgres://rcm_resolve@pooler/rcm',
  ]) {
    const env = { ...on, ...(wrong !== undefined && { RCM_RESOLVE_DATABASE_URL: wrong }) };
    assert.equal(toldOf(env)[0], code, String(wrong));
    // Nothing is asked of it where there are no sessions.
    const { RCM_RESOLVE_DATABASE_URL: given = '' } = env as Record<string, string>;
    assert.equal(settingsOf({ RCM_RESOLVE_DATABASE_URL: given }).resolver, null);
  }
  for (const [count, connections] of [
    ['1', 1],
    ['5', 5],
  ] as const) {
    const env = { ...on, ...resolver, RCM_RESOLVE_CONNECTIONS: count };
    assert.equal(settingsOf(env).resolver?.connections, connections);
  }
  for (const wrong of ['', '0', '6', '1.5', 'five']) {
    const error = refusedWith({ ...on, ...resolver, RCM_RESOLVE_CONNECTIONS: wrong });
    assert.equal(error.code, 'setting.rcm_resolve_connections', wrong);
    assert.equal(error.message, 'set RCM_RESOLVE_CONNECTIONS to a number from 1 to 5');
  }
});

test('settings: our origin and the file of the secret turn the sessions on, and one alone refuses the start [SR-P1-002, LD-215]', () => {
  for (const [secret, mode] of [
    [bytes, 0o400],
    [bytes, 0o600],
    [`${bytes}more`, 0o400],
  ] as const) {
    const env = {
      RCM_ORIGIN: ours,
      RCM_PROOF_SECRET_FILE: secretFile(secret, mode),
      ...resolver,
    };
    const { sessions } = settingsOf(env);
    assert.equal(sessions?.origin, ours);
    assert.equal(sessions.secret.export().toString(), secret);
    // Whoever writes the settings somewhere writes nothing of it.
    assert.equal(inspect(sessions, { depth: 9, showHidden: true }).includes('kkk'), false);
    assert.equal(JSON.stringify(sessions).includes('kkk'), false);
  }
  for (const none of [undefined, '']) {
    const missing = none === undefined ? {} : { RCM_ORIGIN: '', RCM_PROOF_SECRET_FILE: '' };
    assert.equal(settingsOf(missing).sessions, null);
    assert.deepEqual(toldOf({ ...missing, RCM_ORIGIN: ours }), [
      'setting.rcm_proof_secret_file',
      'set RCM_PROOF_SECRET_FILE too: sessions need our origin and the secret',
    ]);
    assert.deepEqual(toldOf({ ...missing, RCM_PROOF_SECRET_FILE: secretFile() }), [
      'setting.rcm_origin',
      'set RCM_ORIGIN too: sessions need our origin and the secret',
    ]);
  }
});

test('settings: our origin is https, a host and a port, and plain http on this computer alone [SR-P1-002]', () => {
  const RCM_PROOF_SECRET_FILE = secretFile();
  for (const [given, origin] of [
    ['https://hub.invented.example:8443', 'https://hub.invented.example:8443'],
    ['https://HUB.invented.example:443', ours],
    ['http://localhost:4100', 'http://localhost:4100'],
    ['http://127.0.0.1:4100', 'http://127.0.0.1:4100'],
  ] as const) {
    assert.equal(
      settingsOf({ RCM_ORIGIN: given, RCM_PROOF_SECRET_FILE, ...resolver }).sessions?.origin,
      origin,
    );
  }
  for (const wrong of [
    ...[`${ours}/`, `${ours}/app`, `${ours}?a`, `${ours}#a`, 'https://a@hub.invented.example'],
    ...['http://hub.invented.example', 'http://localhost.invented.example', 'http://10.0.0.1'],
    ...['hub.invented.example', 'null', '*', 'https://*', ` ${ours}`, 'ftp://localhost'],
  ]) {
    assert.deepEqual(
      toldOf({ RCM_ORIGIN: wrong, RCM_PROOF_SECRET_FILE }),
      [
        'setting.rcm_origin',
        'set RCM_ORIGIN to https://, a host and at most a port; http:// is for this computer alone',
      ],
      wrong,
    );
  }
});

test('settings: a file of the secret that is not there, no file, too short or open to others refuses the start, each by its own code [SR-P1-002]', () => {
  const by = (path: string): [code: unknown, message: string] =>
    toldOf({ RCM_ORIGIN: ours, RCM_PROOF_SECRET_FILE: path });
  const code = (word: string): string => `setting.rcm_proof_secret_file.${word}`;
  const missing = [
    code('missing'),
    'set RCM_PROOF_SECRET_FILE to the whole path of a file that is there and can be read',
  ];
  assert.deepEqual(by(join(top, 'no-secret')), missing);
  assert.deepEqual(by(relative(process.cwd(), secretFile())), missing);
  assert.deepEqual(by(`${top}/a\0`), missing);
  const pipe = join(top, 'pipe');
  assert.equal(spawnSync('mkfifo', ['-m', '600', pipe]).status, 0);
  for (const path of [folder('secret'), pipe, '/dev/zero']) {
    assert.deepEqual(by(path), [code('no_file'), 'RCM_PROOF_SECRET_FILE does not name a file']);
  }
  for (const text of ['', 'k', 'k'.repeat(31)]) {
    assert.deepEqual(by(secretFile(text)), [
      code('short'),
      'the file of RCM_PROOF_SECRET_FILE holds fewer than 32 bytes',
    ]);
  }
  for (const mode of [0o440, 0o404, 0o444, 0o604, 0o640, 0o620, 0o602]) {
    assert.deepEqual(by(secretFile(bytes, mode)), [
      code('open'),
      'the file of RCM_PROOF_SECRET_FILE can be read by others than its owner',
    ]);
  }
});

test('settings: from none to three proxies of ours stand before the server [LD-215]', () => {
  for (const hops of [0, 1, 2, 3]) {
    assert.equal(settingsOf({ RCM_PROXY_HOPS: String(hops) }).proxyHops, hops);
  }
});
