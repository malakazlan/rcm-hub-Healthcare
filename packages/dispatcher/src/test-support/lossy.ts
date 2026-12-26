import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';

/**
 * Stands between the pool and the pooler. After `lose`, the answer to the next COMMIT is
 * not passed on and the connection ends: the server kept the act and nobody here knows.
 */
export async function lossy(to: string): Promise<{ url: string; lose: () => void }> {
  const url = new URL(to);
  const [host, port] = [url.hostname, Number(url.port)];
  let isLosing = false;
  const between = createServer((near) => {
    const far = connect(port, host);
    let isAwaited = false;
    near.on('data', (sent) => {
      isAwaited ||= isLosing && sent.includes('COMMIT');
      far.write(sent);
    });
    far.on('data', (answer) => {
      if (!isAwaited) near.write(answer);
      else if (answer.includes('COMMIT')) {
        isLosing = false;
        near.destroy();
        far.destroy();
      }
    });
    for (const [one, other] of [
      [near, far],
      [far, near],
    ] as const) {
      one.on('error', () => other.destroy());
      one.on('close', () => other.destroy());
    }
  });
  await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
  between.unref();
  const address = between.address();
  assert.ok(address !== null && typeof address === 'object');
  url.port = String(address.port);
  return { url: url.href, lose: () => (isLosing = true) };
}
