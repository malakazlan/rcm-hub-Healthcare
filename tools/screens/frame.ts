import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Picture } from './plan.ts';

/**
 * Serves a page that shows another one in a frame of an exact size. A browser window has a
 * smallest width, about 500: without the frame, a phone picture would be a wide page cut off.
 */
export async function startFrame(): Promise<{
  around: (picture: Picture) => string;
  close: () => void;
}> {
  const server = createServer((request, response) => {
    const { searchParams } = new URL(request.url ?? '', 'http://localhost');
    const value = (name: string): string =>
      (searchParams.get(name) ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(
      `<!doctype html><body style="margin:0"><iframe style="display:block;border:0" ` +
        `width="${value('width')}" height="${value('height')}" src="${value('address')}"></iframe>`,
    );
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    around: ({ address, width, height }) => {
      const query = new URLSearchParams({ address, width: String(width), height: String(height) });
      return `http://127.0.0.1:${String(port)}/?${query.toString()}`;
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
