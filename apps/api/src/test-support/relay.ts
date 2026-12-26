import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { TestContext } from 'node:test';

export interface Relay {
  /** The address given, with the port of the relay. */
  url: string;
  /** Nobody listens at the port, and every connection is ended: the pooler is away. */
  goAway: () => Promise<void>;
  comeBack: () => Promise<void>;
  /** Connections are taken and kept, and nothing passes, until `speak`. */
  hush: () => void;
  speak: () => void;
}

/** Stands in the place of the pooler: a pooler that can go away, fall silent and come back. */
export async function relayTo(t: TestContext, to: string): Promise<Relay> {
  const url = new URL(to);
  const [host, target] = [url.hostname, Number(url.port)];
  const sockets = new Set<Socket>();
  let isSilent = false;
  const between = createServer((near) => {
    const far = connect(target, host);
    for (const [one, other] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.add(one);
      one.on('data', (chunk) => {
        if (!isSilent) other.write(chunk);
      });
      one.on('error', () => other.destroy());
      one.on('close', () => {
        sockets.delete(one);
        other.destroy();
      });
    }
  });
  const listen = async (at: number): Promise<void> => {
    between.listen(at, '127.0.0.1');
    await once(between, 'listening');
  };
  const goAway = async (): Promise<void> => {
    const closed = once(between, 'close');
    between.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  await listen(0);
  const { port } = between.address() as AddressInfo;
  t.after(() => (between.listening ? goAway() : undefined));
  url.port = String(port);
  return {
    url: url.href,
    goAway,
    comeBack: () => listen(port),
    hush: () => (isSilent = true),
    speak: () => (isSilent = false),
  };
}
