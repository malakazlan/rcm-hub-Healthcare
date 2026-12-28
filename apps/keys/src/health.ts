import { createServer, type Server } from 'node:http';

/** Nothing outside this computer, or this container, is answered here. */
export const localAddress = '127.0.0.1';

/** Says that the process runs, and whether it serves: one word, and no reason. */
export function healthDoor(build: string, isReady: () => boolean): Server {
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 },
    ({ method, url }, response) => {
      const say = (status: number, body: object): void => {
        response.writeHead(status, {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json',
        });
        response.end(JSON.stringify(body));
      };
      if (method === 'GET' && url === '/healthz') say(200, { status: 'ok', build });
      else if (method === 'GET' && url === '/readyz') {
        const ready = isReady();
        say(ready ? 200 : 503, { status: ready ? 'ready' : 'unavailable' });
      } else say(404, { error: 'not_found' });
    },
  );
  server.maxConnections = 16;
  return server;
}
