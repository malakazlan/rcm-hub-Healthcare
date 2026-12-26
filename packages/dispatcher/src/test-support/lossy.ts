import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';

/**
 * Stands between the pool and the pooler, and ends the connection of the next COMMIT, which
 * is then not answered. After `lose` its answer is not passed on: the server kept the act.
 * After `cut` the COMMIT itself is not: the server undoes the act. Nobody here knows which.
 */
export async function lossy(
  to: string,
): Promise<{ url: string; lose: () => void; cut: () => void }> {
  const url = new URL(to);
  const [host, port] = [url.hostname, Number(url.port)];
  let isLosing = false;
  let isCutting = false;
  const between = createServer((near) => {
    const far = connect(port, host);
    let isAwaited = false;
    near.on('data', (sent) => {
      if (isCutting && sent.includes('COMMIT')) {
        isCutting = false;
        near.destroy();
        far.destroy();
        return;
      }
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
  return { url: url.href, lose: () => (isLosing = true), cut: () => (isCutting = true) };
}
