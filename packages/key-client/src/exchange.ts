import type { Duplex } from 'node:stream';
import { defect, NoAnswer, silent, silentBy } from './no-answer.ts';

/** The most bytes of the head of an answer, its end included, and of its body. */
export const longestHead = 4096;
export const longestBody = 8192;

const firstBytes = Buffer.from('HTTP/1.1 ');
const endOfHead = '\r\n\r\n';

/** The length of the body that the head of an answer says, when it is one of the door's. */
function lengthIn(text: string): number {
  const [first = '', ...lines] = text.split('\r\n');
  const status = /^HTTP\/1\.1 (\d{3})(?: [ -~]*)?$/.exec(first)?.[1];
  // No two parts of a pattern here may take the same letter: it would try every way to share
  // a long line between them. The blanks around a value are taken off by code.
  const headers = lines.map((line) => /^([!-9;-~]+):([\t -~]*)$/.exec(line));
  if (status === undefined || headers.includes(null)) throw defect('head');
  const valuesOf = (name: string): string[] =>
    headers.flatMap((header) =>
      header?.[1]?.toLowerCase() === name ? [(header[2] ?? '').trim()] : [],
    );
  if (status !== '200') throw defect('status', Number(status));
  if (valuesOf('transfer-encoding').length > 0) throw defect('encoding');
  const [said = '', ...more] = valuesOf('content-length');
  const length = Number(said);
  if (more.length > 0 || !/^\d{1,5}$/.test(said) || length > longestBody) throw defect('length');
  return length;
}

/**
 * The one request of a connection and its answer. The runtime's own HTTP hands out copies of
 * a body, which could not be overwritten, so this reads the one form of answer that the door
 * has: a head with a length, and that many bytes. They are gathered in `bytes`, read there,
 * and overwritten however this ends, as is each piece that the connection gave.
 *
 * An answer names no firm. So a connection has one request, and the caller destroys it whatever
 * came of this; and `read` believes only an answer that names this request.
 */
export function exchange<Answer>(
  socket: Duplex,
  bytes: Buffer,
  request: string,
  signal: AbortSignal,
  read: (body: Buffer) => Answer,
): Promise<Answer> {
  const { promise, resolve, reject } = Promise.withResolvers<Answer>();
  let length = 0;
  let isSent = false;
  /** Where the body begins and ends, as soon as the head is there. */
  let body: { start: number; end: number } | undefined;

  /** Whether the whole answer is there, and nothing else. */
  const take = (chunk: Buffer): boolean => {
    const isTooLong = chunk.length > bytes.length - length;
    chunk.copy(bytes, length);
    chunk.fill(0);
    if (!isSent) throw defect('early');
    if (isTooLong) throw defect(body === undefined ? 'head' : 'length');
    length += chunk.length;
    const begun = Math.min(length, firstBytes.length);
    // Something else may hold anything: no text is made of it.
    if (bytes.compare(firstBytes, 0, begun, 0, begun) !== 0) throw defect('head');
    if (body === undefined) {
      const end = bytes.subarray(0, length).indexOf(endOfHead);
      const start = end + endOfHead.length;
      if (end === -1 ? length > longestHead : start > longestHead) throw defect('head');
      if (end === -1) return false;
      body = { start, end: start + lengthIn(bytes.toString('latin1', 0, end)) };
    }
    if (length > body.end) throw defect('length');
    return length === body.end;
  };

  /** Runs when the turn is over that brought the last byte: more can come in the same one. */
  const finish = (): void => {
    try {
      resolve(read(bytes.subarray(body?.start, length)));
    } catch (error) {
      reject(error);
    }
  };
  const onData = (chunk: Buffer): void => {
    try {
      if (take(chunk)) whole = setImmediate(finish);
    } catch (error) {
      reject(error);
    }
  };
  let whole: NodeJS.Immediate | undefined;
  let failure: unknown;
  const onError = (error: unknown): void => {
    failure = error;
  };
  const onClose = (): void => {
    const code = (failure as { code?: unknown } | undefined)?.code;
    const isGone = failure === undefined || code === 'ECONNRESET' || code === 'EPIPE';
    if (isGone) reject(new NoAnswer('key_client.silent', { why: 'away' }, length === 0));
    else reject(silentBy(failure));
  };
  const onAbort = (): void => {
    reject(silent('late'));
  };
  if (signal.aborted) onAbort();
  else if (socket.destroyed) onClose();
  else {
    signal.addEventListener('abort', onAbort);
    socket.on('data', onData).on('error', onError).on('close', onClose);
    socket.write(request, () => {
      isSent = true;
    });
  }
  return promise.finally(() => {
    clearImmediate(whole);
    signal.removeEventListener('abort', onAbort);
    socket.off('data', onData).off('error', onError).off('close', onClose);
    bytes.fill(0);
  });
}
