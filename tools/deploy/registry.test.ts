import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { readAgain, reasonAtRegistry } from './registry.ts';

const token = randomBytes(30).toString('base64url');
const tag = `ghcr.io/own/repository/application:${'a1'.repeat(20)}`;
const reason = (printed: string, secret = token): string =>
  reasonAtRegistry(printed, secret, [tag]);

test('registry: a reason that is known is told by its name alone [08-3]', () => {
  assert.equal(reason(`ERROR: 401 Unauthorized: ${token}`), 'unauthorized');
  assert.equal(reason('net/http: TLS handshake timeout'), 'timeout');
  for (const known of [
    'denied',
    'forbidden',
    'connection refused',
    'no such host',
    'certificate',
  ]) {
    assert.equal(reason(`ERROR: x ${known}: ${token}`), known);
  }
});

test('registry: a reason that is not known is told in the words of Docker [LD-15/121]', () => {
  for (const [printed, told] of [
    [`ERROR: ${tag}: not found`, `ERROR: ${tag}: not found`],
    [
      'ERROR: failed to do request: Head "https://ghcr.io/v2/own/x?scope=pull": EOF',
      'ERROR: failed to do request: Head [struck out] EOF',
    ],
    [
      `unexpected status from HEAD request to https://ghcr.io/v2/x/${'a1'.repeat(20)}: 429 Too Many Requests`,
      'unexpected status from HEAD request to [struck out] 429 Too Many Requests',
    ],
    [
      "toomanyrequests: retry-after, i/o, (http2) context deadline exceeded; didn't",
      "toomanyrequests: retry-after, i/o, (http2) context deadline exceeded; didn't",
    ],
    [
      'read tcp 10.1.0.4:50000: read: connection reset by peer',
      'read tcp 10.1.0.4:50000: read: connection reset by peer',
    ],
  ] as const) {
    assert.equal(reason(printed), `Docker said: ${told}`);
  }
  assert.equal(reason('one\n\n  two\tthree\n'), 'Docker said: one two three');
  for (const nothing of ['', ' \n']) assert.equal(reason(nothing), 'Docker printed nothing');
});

test('registry: nothing of the form of a credential is told [08-3]', () => {
  const pair = `publisher:${token}`;
  for (const secret of [
    token,
    pair,
    Buffer.from(pair).toString('base64'),
    Buffer.from(token).toString('hex'),
    `"${token}",`,
    `https://${pair}@ghcr.io/v2/`,
    `{"token":"${token}"}`,
    // Of another than ours, and only the start of one.
    ['ghs', 'x'.repeat(8)].join('_'),
    'q7Zk29Lm',
    'abcdefghijklmnopqrstu',
    'abcdefghij-klmnopqrst',
    '1234567',
    // The rest of a line that a program reads as a command, and a sign that is not seen.
    '::add-mask::x',
    'word\u001b[31m',
  ]) {
    assert.equal(
      reason(`ERROR: sent ${secret} twice`),
      'Docker said: ERROR: sent [struck out] twice',
    );
  }
  // One that looks like a word is known by what it is.
  assert.equal(
    reason('sent "openly" and x-openly.', 'openly'),
    'Docker said: sent [struck out] and [struck out]',
  );
});

test('registry: the words are at most 500 signs, and they are the last [LD-15/121]', () => {
  const told = (count: number): string =>
    reason(`${'x'.repeat(9)} `.repeat(count) + 'the end').slice(13);
  assert.equal(told(49), `${'xxxxxxxxx '.repeat(49)}the end`);
  assert.equal(told(80).length, 500);
  assert.match(told(80), / the end$/);
  // What is cut is what was struck out before.
  assert.ok(!reason(`${token} ${'word '.repeat(98)}`).includes(token.slice(-8)));
});

test('registry: what fails is read again after each wait, and then fails [LD-15/121]', async () => {
  const run = async (good: number): Promise<[string, string[], number]> => {
    const said: string[] = [];
    let reads = 0;
    const read = (): Promise<string> => {
      reads += 1;
      return reads === good
        ? Promise.resolve('held')
        : Promise.reject(new Error(`no ${String(reads)}`));
    };
    const { signal } = new AbortController();
    const end = await readAgain(read, signal, (line) => said.push(line), [0, 0.001]).catch(
      (error: unknown) => (error as Error).message,
    );
    return [end, said, reads];
  };
  const [one, two] = ['no 1; once more in 0 s', 'no 2; once more in 0.001 s'];
  assert.deepEqual(await run(1), ['held', [], 1]);
  assert.deepEqual(await run(2), ['held', [one], 2]);
  assert.deepEqual(await run(3), ['held', [one, two], 3]);
  assert.deepEqual(await run(4), ['no 3', [one, two], 3]);
});

test(
  'registry: told to stop, it neither waits nor reads again [08-3]',
  { timeout: 30_000 },
  async () => {
    for (const when of ['while it reads', 'while it waits']) {
      const stop = new AbortController();
      const said: string[] = [];
      let reads = 0;
      const read = (): Promise<string> => {
        reads += 1;
        if (when === 'while it reads') stop.abort();
        return Promise.reject(new Error('no'));
      };
      const say = (line: string): void => {
        said.push(line);
        setImmediate(() => {
          stop.abort();
        });
      };
      await assert.rejects(readAgain(read, stop.signal, say, [600]), { name: 'AbortError' }, when);
      assert.deepEqual([reads, said.length], [1, when === 'while it reads' ? 0 : 1], when);
    }
  },
);
