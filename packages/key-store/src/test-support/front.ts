import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { TestContext } from 'node:test';

/** The database that the first message of a client names: `database`, a zero, its name, a zero. */
const named = /\0database\0([^\0]+)\0/;

/**
 * Stands between a program and the server, and passes everything on. `lead` may send a
 * connection, counted from 1, to another database than the one it asks for, as a pooler
 * with a wrong line would. It listens on a free port, or on the socket of a path.
 */
export async function front(
  t: TestContext,
  server: string,
  { lead = (asked) => asked, path }: Front = {},
): Promise<{ port: number; asked: string[] }> {
  const { hostname, port } = new URL(server);
  const asked: string[] = [];
  const listener = createServer((socket: Socket) => {
    const onward = connect(Number(port), hostname);
    socket.once('data', (first: Buffer) => {
      const text = first.toString('latin1');
      const database = named.exec(text)?.[1] ?? '';
      const other = lead(database, asked.push(database));
      const led = Buffer.from(text.replace(named, `\0database\0${other}\0`), 'latin1');
      led.writeInt32BE(led.length);
      onward.write(led);
      socket.pipe(onward);
      onward.pipe(socket);
    });
    const cut = (): void => {
      socket.destroy();
      onward.destroy();
    };
    for (const end of [socket, onward]) end.on('error', cut).on('close', cut);
  });
  if (path === undefined) listener.listen(0, '127.0.0.1');
  else listener.listen(path);
  await once(listener, 'listening');
  t.after(() => {
    listener.close();
  });
  return { port: path === undefined ? (listener.address() as AddressInfo).port : 0, asked };
}

interface Front {
  lead?: (asked: string, connection: number) => string;
  path?: string;
}
