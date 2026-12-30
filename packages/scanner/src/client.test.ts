import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { canaryBytes, scanner, testSignature, type ScanAnswer } from './index.ts';
import { startFakeScanner, type Behaviour, type Connection } from './test-support/fake-scanner.ts';

const mebibyte = 1_048_576;
const some = new TextEncoder().encode('some invented bytes');

/** A client of a stand-in that behaves as given. */
async function clientOf(t: TestContext, behaviour: Behaviour, limits = { timeLimitMs: 5000 }) {
  const { socket, connections } = await startFakeScanner(t, behaviour);
  return { client: scanner({ socket, databaseDirectory: tmpdir(), ...limits }), connections };
}

/** What the client makes of these words of a scanner that took the whole stream. */
async function madeOf(t: TestContext, words: string): Promise<ScanAnswer> {
  const { client } = await clientOf(t, { whole: ({ socket }) => socket.write(words) });
  return client.scan(some, some.length);
}

async function* pieces(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield await Promise.resolve(chunk);
}

async function folderOf(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'rcm-scan-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('scanner: a scanner that is down, silent, slow, resets, or answers an unknown word or a megabyte of text answers refused or unavailable, never clean [SR-P4-007]', async (t) => {
  const refused = (reason: string) => ({ outcome: 'refused', reason });
  const folder = await folderOf(t);

  const down = scanner({ socket: join(folder, 'none.sock'), databaseDirectory: folder });
  assert.deepEqual(await down.scan(some, some.length), {
    outcome: 'unavailable',
    reason: 'no_socket',
  });
  // A path that is there and that nobody listens on, as after an end by force.
  await writeFile(join(folder, 'left.sock'), '');
  const left = scanner({ socket: join(folder, 'left.sock'), databaseDirectory: folder });
  const failed = { outcome: 'unavailable', reason: 'connect_failed' };
  assert.deepEqual(await left.scan(some, some.length), failed);
  // A Unix socket has no longer path than 107 bytes.
  const long = scanner({ socket: `/${'a'.repeat(120)}`, databaseDirectory: folder });
  assert.deepEqual(await long.scan(some, some.length), failed);

  const silent = await clientOf(t, {}, { timeLimitMs: 300 });
  assert.deepEqual(await silent.client.scan(some, some.length), refused('timed_out'));
  await silent.connections[0]?.closed;

  // A byte now and then does not move the limit.
  const slow = await clientOf(
    t,
    {
      whole: ({ socket }) => {
        const dribble = setInterval(() => socket.write('s'), 50);
        socket.on('close', () => {
          clearInterval(dribble);
        });
      },
    },
    { timeLimitMs: 300 },
  );
  assert.deepEqual(await slow.client.scan(some, some.length), refused('timed_out'));

  const resets = await clientOf(t, { connected: ({ socket }) => socket.destroy() });
  assert.deepEqual(await resets.client.scan(some, some.length), refused('cut_off'));
  const closes = await clientOf(t, { whole: ({ socket }) => socket.destroy() });
  assert.deepEqual(await closes.client.scan(some, some.length), refused('cut_off'));

  assert.deepEqual(await madeOf(t, 'garbage\0'), refused('answer_unknown'));

  let wasCut: boolean | undefined;
  const endless = await clientOf(t, {
    whole: ({ socket }) => {
      socket.write('A'.repeat(mebibyte), (error) => {
        wasCut = Boolean(error);
      });
    },
  });
  assert.deepEqual(await endless.client.scan(some, some.length), refused('answer_too_long'));
  await endless.connections[0]?.closed;
  assert.equal(wasCut, true, 'the client read the megabyte to its end');
});

test('scanner: a socket that is no absolute path is connect_failed, and never a port of the network [SR-P4-007]', async (t) => {
  let calls = 0;
  const network = createServer((accepted) => {
    calls += 1;
    accepted.end('stream: OK\0');
  }).listen(0, '127.0.0.1');
  t.after(() => network.close());
  await once(network, 'listening');
  const { port } = network.address() as AddressInfo;
  for (const socket of [String(port), '70000', '', 'clamd.sock', './clamd.sock']) {
    const client = scanner({ socket, databaseDirectory: tmpdir() });
    const failed = { outcome: 'unavailable', reason: 'connect_failed' };
    assert.deepEqual(await client.scan(some, some.length), failed, socket);
    assert.deepEqual(await client.ping(), { ok: false, reason: 'connect_failed' }, socket);
  }
  assert.equal(calls, 0);
});

test('scanner: a reset in the middle of a stream is cut_off, not a scanner that is not there [SR-P4-007]', async (t) => {
  const { client, connections } = await clientOf(t, {
    connected: ({ socket }) => {
      socket.pause();
    },
  });
  // More than the stand-in has read when it goes: what is left unread makes the end a reset.
  const piece = new Uint8Array(150_000);
  const over = Promise.withResolvers<undefined>();
  async function* waiting() {
    yield piece;
    connections[0]?.socket.destroy();
    await over.promise;
  }
  const answer = await client.scan(waiting(), 2 * piece.length);
  over.resolve(undefined);
  assert.deepEqual(answer, { outcome: 'refused', reason: 'cut_off' });
  assert.equal(connections.length, 1);
});

test('scanner: the time limit is exact: nothing a millisecond before it, timed_out at it [SR-P4-007]', async (t) => {
  const waiting = Promise.withResolvers<undefined>();
  const { client, connections } = await clientOf(
    t,
    {
      whole: () => {
        waiting.resolve(undefined);
      },
    },
    { timeLimitMs: 500 },
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answer: ScanAnswer | undefined;
  const scanned = client.scan(some, some.length).then((given) => (answer = given));
  await waiting.promise;
  t.mock.timers.tick(499);
  await new Promise(setImmediate);
  assert.equal(answer, undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(await scanned, { outcome: 'refused', reason: 'timed_out' });
  await connections[0]?.closed;
});

test('scanner: a connection that is not there within its own limit is timed_out [SR-P4-007]', async (t) => {
  const { socket } = await startFakeScanner(t, {
    whole: (connection) => connection.socket.write('stream: OK\0'),
  });
  const client = scanner({ socket, databaseDirectory: tmpdir(), connectLimitMs: 1 });
  const scanned = client.scan(some, some.length);
  // The connection is made in the background; this thread looks at it only after the limit.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  assert.deepEqual(await scanned, { outcome: 'refused', reason: 'timed_out' });
});

test('scanner: each answer is matched whole, and what is not on the list is answer_unknown [SR-P4-007]', async (t) => {
  const clean = { outcome: 'clean' };
  const found = (name: string) => ({ outcome: 'found', name });
  const refused = (reason: string) => ({ outcome: 'refused', reason });
  const unknown = refused('answer_unknown');
  const cases: [words: string, answer: object][] = [
    ['stream: OK\0', clean],
    ['stream: Invented.Name_1-2 FOUND\0', found('Invented.Name_1-2')],
    // The scanner marks what is not of its own set.
    ['stream: RcmHub.TestSignature.UNOFFICIAL FOUND\0', found('RcmHub.TestSignature')],
    [`stream: ${'X'.repeat(120)} FOUND\0`, found('X'.repeat(120))],
    [`stream: ${'X'.repeat(121)} FOUND\0`, unknown],
    [`stream: ${'X'.repeat(300)} FOUND\0`, unknown],
    ['stream: Two Words FOUND\0', unknown],
    ['stream:  FOUND\0', unknown],
    ['stream: Heuristics.Encrypted.Zip FOUND\0', refused('encrypted')],
    ['stream: Heuristics.Encrypted.PDF FOUND\0', refused('encrypted')],
    ['stream: Heuristics.Limits.Exceeded.MaxFileSize FOUND\0', refused('over_limit')],
    ['stream: Heuristics.Broken.Executable FOUND\0', refused('heuristic')],
    ['INSTREAM size limit exceeded. ERROR\0', refused('scanner_error')],
    ['stream: Can not open file ERROR\0', refused('scanner_error')],
    ['stream: ok\0', unknown],
    ['stream: OK \0', unknown],
    [' stream: OK\0', unknown],
    ['INSTREAM stream: X FOUND\0', unknown],
    ['stream: OK\n\0', unknown],
    ['stream: OK\0stream: OK\0', unknown],
    ['stream:\0 OK\0', unknown],
    ['stream: X FOUND\nstream: OK\0', unknown],
    ['OK\0', unknown],
    ['\0', unknown],
    [`${'A'.repeat(511)}\0`, unknown],
    [`${'A'.repeat(512)}\0`, refused('answer_too_long')],
  ];
  for (const [words, answer] of cases) {
    assert.deepEqual(await madeOf(t, words), answer, JSON.stringify(words.slice(0, 60)));
  }

  // Only its zero byte ends an answer: without it the scanner was cut off, whatever it had said.
  for (const words of ['stream: OK', 'stream: O', 'stream: Invented.Name FOUND']) {
    const ends = await clientOf(t, { whole: ({ socket }) => socket.end(words) });
    assert.deepEqual(await ends.client.scan(some, some.length), refused('cut_off'), words);
  }
  // An answer can come in two pieces.
  const inPieces = await clientOf(t, {
    whole: ({ socket }) => {
      socket.write('stre');
      setTimeout(() => socket.write('am: OK\0'), 50);
    },
  });
  assert.deepEqual(await inPieces.client.scan(some, some.length), clean);
});

test('scanner: a scanner that says clean before it has the whole stream is not believed [SR-P4-007]', async (t) => {
  const { client } = await clientOf(t, {
    commanded: ({ socket }) => socket.write('stream: OK\0'),
  });
  async function* slowly() {
    yield some;
    await wait(200);
    yield some;
  }
  assert.deepEqual(await client.scan(slowly(), 2 * some.length), {
    outcome: 'refused',
    reason: 'answer_unknown',
  });
});

test('scanner: the bytes arrive as they are, in frames of at most 1 MiB, and an empty piece does not end them [FR-P4-035]', async (t) => {
  const { client, connections } = await clientOf(t, {
    whole: ({ socket }) => socket.write('stream: OK\0'),
  });
  const clean = { outcome: 'clean' };

  const large = Uint8Array.from({ length: 2 * mebibyte + 5 }, (_, at) => (at * 7) % 253);
  assert.deepEqual(await client.scan(large, large.length), clean);
  assert.equal(connections[0]?.command, 'zINSTREAM');
  assert.deepEqual(connections[0].frames, [mebibyte, mebibyte, 5, 0]);
  assert.ok(connections[0].content.equals(large));

  const chunks = pieces(some, new Uint8Array(0), some);
  assert.deepEqual(await client.scan(chunks, 2 * some.length), clean);
  assert.deepEqual(connections[1]?.frames, [some.length, some.length, 0]);
  assert.equal(connections[1].content.toString(), 'some invented bytessome invented bytes');

  // An empty file is refused before the scan, by the check of its kind. Here it is sent.
  assert.deepEqual(await client.scan(new Uint8Array(0), 0), clean);
  assert.deepEqual(connections[2]?.frames, [0]);
});

test('scanner: a source is read no faster than the scanner takes it, a frame at a time [NFR-RES-16]', async (t) => {
  const { client, connections } = await clientOf(t, {
    connected: ({ socket }) => {
      socket.pause();
    },
    whole: ({ socket }) => socket.write('stream: OK\0'),
  });
  let taken = 0;
  async function* counted() {
    for (; taken < 20;) {
      taken += 1;
      yield await Promise.resolve(new Uint8Array(mebibyte));
    }
  }
  const scanned = client.scan(counted(), 20 * mebibyte);
  await wait(300);
  assert.ok(taken >= 1 && taken <= 2, `${String(taken)} frames were taken from the source`);
  connections[0]?.socket.resume();
  assert.deepEqual(await scanned, { outcome: 'clean' });
  assert.equal(taken, 20);
});

test('scanner: a size over the limit of a file is refused without a connection, and a source of another size is cut off [FR-P4-035]', async (t) => {
  const { client, connections } = await clientOf(t, {
    whole: ({ socket }) => socket.write('stream: OK\0'),
  });
  assert.deepEqual(await client.scan(some, 209_715_201), {
    outcome: 'refused',
    reason: 'over_limit',
  });
  assert.equal(connections.length, 0);

  const cutOff = { outcome: 'refused', reason: 'cut_off' };
  async function* broken() {
    yield await Promise.resolve(some);
    throw new Error('the source is gone');
  }
  const sources: [string, AsyncIterable<Uint8Array> | Uint8Array, number][] = [
    ['a byte more', pieces(some, new Uint8Array(1)), some.length],
    ['a byte more, all at once', some, some.length - 1],
    ['a byte less', some, some.length + 1],
    ['a source that fails', broken(), some.length],
    ['no size', some, NaN],
  ];
  for (const [what, source, size] of sources) {
    const before: number = connections.length;
    assert.deepEqual(await client.scan(source, size), cutOff, what);
    // The client is done with a connection before the stand-in has seen it.
    while (connections.length === before) await wait(1);
    const connection: Connection | undefined = connections[before];
    assert.ok(connection);
    await connection.closed;
    assert.ok(!connection.frames.includes(0), `${what}: the stream was ended as whole`);
  }

  // A file that grows without an end is left at the first byte too many.
  let taken = 0;
  async function* growing() {
    while (taken < 50) {
      taken += 1;
      yield await Promise.resolve(some);
    }
  }
  assert.deepEqual(await client.scan(growing(), 2 * some.length), cutOff);
  assert.equal(taken, 3);
});

test('scanner: ping gives the version, and the closed reason why not [ST-P4-002]', async (t) => {
  const folder = await folderOf(t);
  const answering = (pong: string, version: string) =>
    clientOf(t, {
      commanded: ({ socket, command }) => {
        socket.write(command === 'zPING' ? pong : command === 'zVERSION' ? version : '?\0');
      },
    });
  const pinged = async (pong: string, version: string) =>
    (await answering(pong, version)).client.ping();
  const good = { ok: true, version: '1.4.7' };
  assert.deepEqual(await pinged('PONG\0', 'ClamAV 1.4.7\0'), good);
  assert.deepEqual(await pinged('PONG\0', 'ClamAV 1.4.7/28210/Thu Dec 24 09:00:00 2026\0'), good);
  const no = (reason: string) => ({ ok: false, reason });
  for (const [pong, version] of [
    ['PANG\0', 'ClamAV 1.4.7\0'],
    ['PONG\0', 'Another 1.4.7\0'],
    ['PONG\0', 'ClamAV 1.4.7\n\0'],
    ['A'.repeat(600), 'ClamAV 1.4.7\0'],
  ] as const) {
    assert.deepEqual(await pinged(pong, version), no('answer_unknown'));
  }

  const { socket } = await startFakeScanner(t, {});
  const silent = scanner({ socket, databaseDirectory: folder, connectLimitMs: 200 });
  assert.deepEqual(await silent.ping(), no('not_answering'));
  const closes = await clientOf(t, { connected: (connection) => connection.socket.destroy() });
  assert.deepEqual(await closes.client.ping(), no('not_answering'));
  const none = scanner({ socket: join(folder, 'none.sock'), databaseDirectory: folder });
  assert.deepEqual(await none.ping(), no('no_socket'));
  await writeFile(join(folder, 'left.sock'), '');
  const left = scanner({ socket: join(folder, 'left.sock'), databaseDirectory: folder });
  assert.deepEqual(await left.ping(), no('connect_failed'));
});

test('scanner: the canary is judged by the name of our own signature [ADR-042]', async (t) => {
  assert.equal(canaryBytes.length, 1034);
  assert.equal(testSignature.name, 'RcmHub.TestSignature');
  const judged = async (words: string) =>
    (await clientOf(t, { whole: ({ socket }) => socket.write(words) })).client.canary();
  assert.deepEqual(await judged('stream: RcmHub.TestSignature.UNOFFICIAL FOUND\0'), { ok: true });
  for (const [words, reason] of [
    ['stream: OK\0', 'captured'],
    ['stream: Another.Name FOUND\0', 'found'],
    ['garbage\0', 'refused'],
  ] as const) {
    assert.deepEqual(await judged(words), { ok: false, reason });
  }
  const none = scanner({ socket: '/none/clamd.sock', databaseDirectory: '/none' });
  assert.deepEqual(await none.canary(), { ok: false, reason: 'unavailable' });
});

test('scanner: the age of the signatures is that of the newest file of the feed, and our own files do not hide an old one [ST-P4-002]', async (t) => {
  const folder = await folderOf(t);
  const client = scanner({ socket: join(folder, 'none.sock'), databaseDirectory: folder });
  const now = new Date('2026-12-29T12:00:00Z');
  const none = { ok: false, reason: 'no_database' };
  assert.deepEqual(await client.signatureAge(now), none);

  const put = async (name: string, written: string) => {
    await writeFile(join(folder, name), 'invented');
    await utimes(join(folder, name), new Date(written), new Date(written));
  };
  for (const own of ['rcm.ndb', 'own.hdb', 'rcm.ndb.sha256', 'notes.txt']) {
    await put(own, '2026-12-29T11:59:00Z');
    assert.deepEqual(await client.signatureAge(now), none, own);
  }
  for (const [name, written, ageSeconds] of [
    ['daily.cld', '2026-12-25T12:00:00Z', 345_600],
    ['main.cvd', '2026-12-29T10:00:00Z', 7200],
    ['bytecode.cld', '2026-12-29T11:00:00Z', 3600],
    ['old.cvd', '2026-12-01T00:00:00Z', 3600],
  ] as const) {
    await put(name, written);
    assert.deepEqual(await client.signatureAge(now), { ok: true, ageSeconds }, name);
  }
  // A file that goes between the list and the look at it, as in an update of the feed.
  await symlink(join(folder, 'gone'), join(folder, 'gone.cvd'));
  assert.deepEqual(await client.signatureAge(now), { ok: true, ageSeconds: 3600 });
  await put('now.cvd', '2026-12-29T12:00:00Z');
  assert.deepEqual(await client.signatureAge(now), { ok: true, ageSeconds: 0 });
  // A time to come says nothing of an age, and would hide an old feed for as long.
  await put('late.cvd', '2026-12-29T12:00:01Z');
  assert.deepEqual(await client.signatureAge(now), { ok: false, reason: 'in_future' });
  const nowhere = scanner({ socket: '/none', databaseDirectory: join(folder, 'none') });
  assert.deepEqual(await nowhere.signatureAge(now), none);
});
