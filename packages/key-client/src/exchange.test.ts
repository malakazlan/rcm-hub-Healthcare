import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { exchange, longestBody, longestHead } from './exchange.ts';
import { NoAnswer } from './no-answer.ts';

/** A connection of which a test is the other side. */
function wire(): { socket: Duplex; sent: () => string; say: (chunk: Buffer) => void } {
  let sent = '';
  const socket = new Duplex({
    read: () => undefined,
    write: (chunk: Buffer, _encoding, done) => {
      sent += chunk.toString();
      done();
    },
  });
  return { socket, sent: () => sent, say: (chunk) => void socket.push(chunk) };
}
const head = (length: number, ...more: string[]): string =>
  ['HTTP/1.1 200 OK', `Content-Length: ${String(length)}`, ...more, '', ''].join('\r\n');
const isNought = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);
const newBytes = (): Buffer => Buffer.alloc(longestHead + longestBody);

test('key client: the bytes of an answer are all overwritten when the call ends [NFR-KEY-09]', async () => {
  const { socket, sent, say } = wire();
  const bytes = newBytes();
  const body = randomBytes(300);
  const over = new AbortController();
  let read: Buffer | undefined;
  const asked = exchange(socket, bytes, 'request', over.signal, (found) => {
    assert.ok(found.equals(body));
    // The very bytes, and no copy that nobody would overwrite.
    assert.equal(found.buffer, bytes.buffer);
    read = found;
    return 'read';
  });
  await new Promise(setImmediate);
  // In pieces: within the head, within its end, and within the body.
  const whole = Buffer.concat([Buffer.from(head(300, 'Connection: keep-alive')), body]);
  const end = whole.indexOf('\r\n\r\n');
  const pieces = [whole.subarray(0, 9), whole.subarray(9, end + 2), whole.subarray(end + 2, -7)];
  const chunks = [...pieces, whole.subarray(-7)].map((piece) => Buffer.from(piece));
  for (const chunk of chunks) {
    say(chunk);
    await new Promise(setImmediate);
  }
  assert.equal(await asked, 'read');
  assert.equal(sent(), 'request');
  assert.equal(read?.length, 300);
  for (const one of [bytes, ...chunks]) assert.ok(isNought(one));
  // Nothing of the call stays on the connection.
  for (const name of ['data', 'error']) assert.equal(socket.listenerCount(name), 0);
});

test('key client: they are overwritten however the call ends [NFR-KEY-09]', async () => {
  const part = Buffer.concat([Buffer.from(head(300)), randomBytes(200)]);
  const endings: [what: string, end: (socket: Duplex, over: AbortController) => void][] = [
    ['cut off', (socket) => socket.destroy()],
    ['reset', (socket) => socket.destroy(Object.assign(new Error('x'), { code: 'ECONNRESET' }))],
    [
      'too late',
      (_socket, over) => {
        over.abort();
      },
    ],
    ['too much', (socket) => socket.push(randomBytes(101))],
    ['a reader that fails', (socket) => socket.push(randomBytes(100))],
  ];
  for (const [what, end] of endings) {
    const { socket, say } = wire();
    socket.on('error', () => undefined);
    const bytes = newBytes();
    const over = new AbortController();
    const chunk = Buffer.from(part);
    const asked = exchange(socket, bytes, 'request', over.signal, () => assert.fail('read'));
    const ended = assert.rejects(asked, Error, what);
    await new Promise(setImmediate);
    say(chunk);
    await new Promise(setImmediate);
    assert.ok(!isNought(bytes), what);
    end(socket, over);
    await ended;
    assert.ok(isNought(bytes), what);
    assert.ok(isNought(chunk), what);
  }
});

test('key client: only a connection that ends before the first byte was not answered [ADR-021]', async () => {
  const reset = Object.assign(new Error('x'), { code: 'ECONNRESET' });
  const alert = Object.assign(new Error('x'), { code: 'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA' });
  for (const [error, said, isUnanswered] of [
    [undefined, '', true],
    [reset, '', true],
    [undefined, 'H', false],
    [reset, 'H', false],
    [alert, '', false],
  ] as const) {
    const { socket, say } = wire();
    socket.on('error', () => undefined);
    const never = new AbortController().signal;
    const asked = exchange(socket, newBytes(), 'request', never, () => undefined);
    const ended = assert.rejects(asked, (thrown) => {
      assert.ok(thrown instanceof NoAnswer);
      assert.deepEqual([thrown.code, thrown.isUnanswered], ['key_client.silent', isUnanswered]);
      return true;
    });
    await new Promise(setImmediate);
    if (said !== '') say(Buffer.from(said));
    await new Promise(setImmediate);
    socket.destroy(error);
    await ended;
  }
});

/** A call that has to fail as a mistake of the door. */
const isDefect = (asked: Promise<unknown>, reason: string): Promise<void> =>
  assert.rejects(asked, (thrown) => {
    assert.ok(thrown instanceof NoAnswer);
    assert.deepEqual([thrown.code, thrown.fields], ['key_client.defect', { reason }]);
    return true;
  });

test('key client: what comes in the same turn after an answer spoils it, and is overwritten [ADR-021, NFR-KEY-09]', async () => {
  const { socket } = wire();
  const bytes = newBytes();
  const never = new AbortController().signal;
  const asked = exchange(socket, bytes, 'request', never, () => assert.fail('read'));
  const ended = isDefect(asked, 'length');
  await new Promise(setImmediate);
  const more = randomBytes(100);
  socket.emit('data', Buffer.from(`${head(4)}read`));
  // A turn has more than one piece, and each may be followed by the work of a promise.
  await Promise.resolve();
  socket.emit('data', more);
  await ended;
  for (const one of [bytes, more]) assert.ok(isNought(one));
});

test('key client: an answer that begins before the request was sent whole is none [ADR-021]', async () => {
  let written = (): void => undefined;
  const socket = new Duplex({
    read: () => undefined,
    write: (_chunk, _encoding, done) => {
      written = done;
    },
  });
  const never = new AbortController().signal;
  const early = exchange(socket, newBytes(), 'request', never, () => assert.fail('read'));
  const ended = isDefect(early, 'early');
  const chunk = Buffer.from(`${head(4)}read`);
  socket.push(chunk);
  await new Promise(setImmediate);
  written();
  await ended;
  assert.ok(isNought(chunk));
});

test('key client: no text is made of what does not begin as an answer [NFR-KEY-09]', async (t) => {
  for (const [said, reason] of [
    [`${'x'.repeat(50)}\r\n\r\n`, 'head'],
    [' HTTP/1.1 200 OK\r\n\r\n', 'head'],
    ['HTTP/1.0 200 OK\r\n\r\n', 'head'],
    // Not even its end is waited for.
    ['HTTX', 'head'],
  ] as const) {
    const { socket, say } = wire();
    const bytes = newBytes();
    const toText = t.mock.method(bytes, 'toString');
    const never = new AbortController().signal;
    const ended = isDefect(
      exchange(socket, bytes, 'request', never, () => assert.fail('read')),
      reason,
    );
    await new Promise(setImmediate);
    say(Buffer.from(said));
    await ended;
    assert.equal(toText.mock.callCount(), 0);
  }
});
