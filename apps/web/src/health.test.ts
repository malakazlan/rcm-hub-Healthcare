import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readHealth } from './health.ts';

test('web: only a well-formed answer of the server counts as one', async (t) => {
  let answer: () => Promise<Response>;
  const asked = t.mock.method(globalThis, 'fetch', () => answer());
  const healthFrom = (text: string, status = 200): ReturnType<typeof readHealth> => {
    answer = () => Promise.resolve(new Response(text, { status }));
    return readHealth();
  };

  assert.deepEqual(await healthFrom('{"status":"ok","build":"dev"}'), { build: 'dev' });
  assert.deepEqual(asked.mock.calls[0]?.arguments, ['/api/healthz']);
  assert.equal(await healthFrom('{"status":"ok","build":"dev"}', 500), null);
  for (const other of ['', 'text', 'null', '{}', '{"status":"ok"}', '{"build":"dev"}']) {
    assert.equal(await healthFrom(other), null, other);
  }
  answer = () => Promise.reject(new TypeError('no connection'));
  assert.equal(await readHealth(), null);
});
