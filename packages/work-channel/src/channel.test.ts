import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { channelOn, type Closed, type FromRunner } from './index.ts';

const folder = mkdtempSync(join(import.meta.dirname, '.t-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** A channel that does not close when it should fails its test, and does not hold the run. */
const patience = { timeout: 20_000 };
let made = 0;
/** A raw peer of a channel that reads what a runner says. */
async function pair(t: TestContext) {
  const path = join(folder, String((made += 1)));
  const server = createServer({ allowHalfOpen: true }).listen(path);
  await once(server, 'listening');
  const peer = connect(path);
  const [socket] = (await once(server, 'connection')) as [Socket];
  t.after(() => {
    peer.destroy();
    socket.destroy();
    server.close();
  });
  const messages: FromRunner[] = [];
  const closed = Promise.withResolvers<Closed>();
  let closings = 0;
  const channel = channelOn(socket, 'runner', {
    onMessage: (message) => void messages.push(message),
    onClosed: (why) => {
      closings += 1;
      closed.resolve(why);
    },
  });
  return { peer, channel, messages, closed: closed.promise, closings: () => closings };
}
const beat = (free: number): string => `{"t":"beat","free":${String(free)}}`;

test('channel: messages arrive whole however their bytes are cut [LD-204]', patience, async (t) => {
  const { peer, messages, closed } = await pair(t);
  for (const piece of ['{"t":"be', 'at","free":1}\n{"t":"beat"', ',"free":2}', '\n']) {
    peer.write(piece);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  peer.end(`${beat(3)}\n`);
  assert.equal(await closed, 'lost');
  assert.deepEqual(
    messages.map((message) => message.free),
    [1, 2, 3],
  );
});

test(
  'channel: a line that is too long, no message or no text closes the connection [LD-204]',
  patience,
  async (t) => {
    const exactly = (length: number): string =>
      `${beat(1)
        .slice(0, -1)
        .padEnd(length - 1)}}`;
    const cases: [string, string | Buffer, Closed, number][] = [
      ['4096 bytes are read', `${exactly(4096)}\n`, 'lost', 1],
      ['one more is not', `${exactly(4097)}\n${beat(1)}\n`, 'too_long', 0],
      ['nor without an end', 'x'.repeat(4097), 'too_long', 0],
      ['bytes are counted, and not letters', 'é'.repeat(2049), 'too_long', 0],
      ['no message', `${beat(1)}\nhello\n${beat(2)}\n`, 'no_message', 1],
      ['an empty line', '\n', 'no_message', 0],
      ['no text', Buffer.from([0x22, 0xff, 0x22, 0x0a]), 'no_message', 0],
      ['a message without its end', beat(1), 'lost', 0],
    ];
    for (const [what, sent, why, read] of cases) {
      const { peer, messages, closed, closings } = await pair(t);
      peer.on('error', () => undefined);
      peer.end(sent);
      assert.equal(await closed, why, what);
      assert.equal(messages.length, read, what);
      await once(peer, 'close');
      assert.equal(closings(), 1, what);
    }
  },
);

const end = `{"t":"end","id":"0193a000-0000-7000-8000-0000000000a1","outcome":"finished","free":1}\n`;

test(
  'channel: steps that end quickly are let through: 3,000 at 500 a second [LD-204]',
  patience,
  async (t) => {
    const quick = await pair(t);
    const begun = performance.now();
    for (let sent = 0; sent < 3000; sent += 50) {
      quick.peer.write(end.repeat(50));
      // By the clock, so that a slow timer does not make it fewer a second.
      const next = begun + ((sent + 50) / 500) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.max(next - performance.now(), 0)));
    }
    quick.peer.end();
    assert.equal(await quick.closed, 'lost');
    assert.equal(quick.messages.length, 3000);
  },
);

test(
  'channel: more than 2,000 lines in a second close it, and 2,000 do not [LD-204]',
  patience,
  async (t) => {
    const few = await pair(t);
    few.peer.end(end.repeat(2000));
    assert.equal(await few.closed, 'lost');
    assert.equal(few.messages.length, 2000);

    const many = await pair(t);
    many.peer.on('error', () => undefined);
    many.peer.write(end.repeat(2001));
    assert.equal(await many.closed, 'too_many');
    assert.equal(many.messages.length, 2000);
  },
);

test('channel: a peer that does not read is given up, once [LD-204]', patience, async (t) => {
  const { channel, closed, closings } = await pair(t);
  // The peer never reads: what the system does not take stays with us.
  for (let at = 0; at < 100_000 && closings() === 0; at += 1) channel.send({ t: 'beat', free: 1 });
  assert.equal(closings(), 1);
  assert.equal(await closed, 'not_read');
  channel.send({ t: 'beat', free: 1 });
  assert.equal(closings(), 1);
});

test(
  'channel: what is said is sent before the end, and nothing after it [LD-204]',
  patience,
  async (t) => {
    const { peer, channel, closed } = await pair(t);
    let heard = '';
    peer.on('data', (chunk: Buffer) => (heard += chunk.toString()));
    channel.send({ t: 'beat', free: 1 });
    channel.end();
    channel.send({ t: 'beat', free: 2 });
    peer.write(`${beat(1)}\n`);
    assert.equal(await closed, 'ended');
    await once(peer, 'close');
    assert.equal(heard, `${beat(1)}\n`);
  },
);
