import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { settingsOf } from './settings.ts';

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
    { port: 65_535, host: '::', build: '0123abc', database: url, connections: 7 },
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
