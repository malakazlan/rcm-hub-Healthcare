import type { Duplex } from 'node:stream';
import { defect, NoAnswer, silent, silentBy } from './no-answer.ts';

/** The most bytes of the head of an answer, its end included, and of its body. */
export const longestHead = 4096;
export const longestBody = 8192;

export interface Exchanged<Answer> {
  answer: Answer;
  /** Whether the door keeps the connection for another call. */
  isKept: boolean;
}

const endOfHead = '\r\n\r\n';

/** What the head of an answer says, when it is one of the door's. */
function headOf(text: string): { length: number; isKept: boolean } {
  const [first = '', ...lines] = text.split('\r\n');
  const status = /^HTTP\/1\.1 (\d{3})(?: [ -~]*)?$/.exec(first)?.[1];
  const headers = lines.map((line) => /^([!-9;-~]+):[ \t]*([ -~]*?)[ \t]*$/.exec(line));
  if (status === undefined || headers.includes(null)) throw defect('head');
  const valuesOf = (name: string): string[] =>
    headers.flatMap((header) => (header?.[1]?.toLowerCase() === name ? [header[2] ?? ''] : []));
  if (status !== '200') throw defect('status', Number(status));
  if (valuesOf('transfer-encoding').length > 0) throw defect('encoding');
  const [said = '', ...more] = valuesOf('content-length');
  const length = Number(said);
  if (more.length > 0 || !/^\d{1,5}$/.test(said) || length > longestBody) throw defect('length');
  return { length, isKept: !valuesOf('connection').some((value) => /close/i.test(value)) };
}

/**
 * One request and its answer over a connection that nobody else uses meanwhile. The runtime's
 * own HTTP hands out copies of a body, which could not be overwritten, so this reads the one
 * form of answer that the door has: a head with a length, and that many bytes. They are
 * gathered in `bytes`, read there, and overwritten however this ends, as is each piece that
 * the connection gave.
 *
 * A connection of which this failed is not to be used again.
 */
export function exchange<Answer>(
  socket: Duplex,
  bytes: Buffer,
  request: string,
  signal: AbortSignal,
  read: (body: Buffer) => Answer,
): Promise<Exchanged<Answer>> {
  const { promise, resolve, reject } = Promise.withResolvers<Exchanged<Answer>>();
  let length = 0;

  /** Whether the whole answer is there. */
  const take = (chunk: Buffer): Exchanged<Answer> | undefined => {
    const isTooLong = chunk.length > bytes.length - length;
    chunk.copy(bytes, length);
    chunk.fill(0);
    if (isTooLong) throw defect(bytes.indexOf(endOfHead) === -1 ? 'head' : 'length');
    length += chunk.length;
    const end = bytes.subarray(0, length).indexOf(endOfHead);
    const start = end + endOfHead.length;
    if (end === -1 ? length > longestHead : start > longestHead) throw defect('head');
    if (end === -1) return undefined;
    const head = headOf(bytes.toString('latin1', 0, end));
    if (length > start + head.length) throw defect('length');
    if (length < start + head.length) return undefined;
    return { answer: read(bytes.subarray(start, length)), isKept: head.isKept };
  };

  const onData = (chunk: Buffer): void => {
    try {
      const whole = take(chunk);
      if (whole !== undefined) resolve(whole);
    } catch (error) {
      reject(error);
      // More can come in the turn that brought the whole answer: the answer stands then, and
      // the connection does not.
      socket.destroy();
    }
  };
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
    socket.write(request);
  }
  return promise.finally(() => {
    signal.removeEventListener('abort', onAbort);
    socket.off('data', onData).off('error', onError).off('close', onClose);
    bytes.fill(0);
  });
}
