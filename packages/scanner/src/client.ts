import { limits } from '@rcm/file-child-contract';
import { readdir, stat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { readAnswer, refused, type ScanAnswer } from './answer.ts';
import { converse, write, type Heard } from './conversation.ts';
import { canaryBytes, testSignature } from './test-signature.ts';

export interface ScannerOptions {
  /** The path of the scanner's Unix socket. */
  socket: string;
  databaseDirectory: string;
  /** How long one scan may take. */
  timeLimitMs?: number;
  /** How long a connection may take, and the answer to a ping. */
  connectLimitMs?: number;
}

export interface Scanner {
  /** Sends a file of this size and never holds it whole. Another size than this is refused. */
  scan: (bytes: AsyncIterable<Uint8Array> | Uint8Array, size: number) => Promise<ScanAnswer>;
  ping: () => Promise<
    | { ok: true; version: string }
    | { ok: false; reason: 'no_socket' | 'connect_failed' | 'not_answering' | 'answer_unknown' }
  >;
  /** Sends a file with our own test signature: a scanner that calls it clean is captured. */
  canary: () => Promise<{ ok: true } | { ok: false; reason: 'captured' | ScanAnswer['outcome'] }>;
  /** The age of the newest signature file of the feed. Our own files do not count. */
  signatureAge: (
    now: Date,
  ) => Promise<
    { ok: true; ageSeconds: number } | { ok: false; reason: 'no_database' | 'in_future' }
  >;
}

const frameLimit = 1_048_576;
/** The files of the feed. Our own signatures are of another kind and say nothing of its age. */
const feedFile = /\.(?:cvd|cld)$/;
/** A command that starts with z ends in a zero byte, and so does its answer. */
const command = (name: string): Uint8Array => new TextEncoder().encode(`z${name}\0`);

/** The one client of the resident scanner. Every answer is a value of a closed list. */
export function scanner({
  socket,
  databaseDirectory,
  timeLimitMs = 300_000,
  connectLimitMs = 2000,
}: ScannerOptions): Scanner {
  const scan: Scanner['scan'] = async (bytes, size) => {
    if (size > limits.file) return refused('over_limit');
    const heard = await converse({
      socket,
      connectLimitMs,
      timeLimitMs,
      send: (connection) => sendStream(connection, bytes, size),
      last: new Uint8Array(4),
    });
    return answerOf(heard);
  };

  const ask = (name: string): Promise<Heard> =>
    converse({ socket, connectLimitMs, timeLimitMs: connectLimitMs, last: command(name) });

  return {
    scan,
    ping: async () => {
      const pong = await ask('PING');
      if (pong.heard !== 'words') return { ok: false, reason: pingFailure(pong) };
      if (pong.words !== 'PONG') return { ok: false, reason: 'answer_unknown' };
      const said = await ask('VERSION');
      if (said.heard !== 'words') return { ok: false, reason: pingFailure(said) };
      // With a database of its makers it adds that one's number and date.
      const version = /^ClamAV (\d+\.\d+\.\d+)(?:\/[ -~]*)?$/.exec(said.words)?.[1];
      return version === undefined
        ? { ok: false, reason: 'answer_unknown' }
        : { ok: true, version };
    },
    canary: async () => {
      const answer = await scan(canaryBytes, canaryBytes.length);
      if (answer.outcome === 'clean') return { ok: false, reason: 'captured' };
      return answer.outcome === 'found' && answer.name === testSignature.name
        ? { ok: true }
        : { ok: false, reason: answer.outcome };
    },
    signatureAge: async (now) => {
      const files = await readdir(databaseDirectory).catch(() => []);
      const looks = await Promise.allSettled(
        files
          .filter((file) => feedFile.test(file))
          .map(async (file) => Math.floor((await stat(join(databaseDirectory, file))).mtimeMs)),
      );
      // An update of the feed can take a file away after it was listed.
      const written = looks.flatMap((look) => (look.status === 'fulfilled' ? [look.value] : []));
      if (written.length === 0) return { ok: false, reason: 'no_database' };
      const age = now.getTime() - Math.max(...written);
      return age < 0
        ? { ok: false, reason: 'in_future' }
        : { ok: true, ageSeconds: Math.floor(age / 1000) };
    },
  };
}

function answerOf(heard: Heard): ScanAnswer {
  switch (heard.heard) {
    case 'words': {
      const answer = readAnswer(heard.words);
      // Nobody can call a stream clean whose end has not come.
      return answer.outcome === 'clean' && !heard.isAfterAll ? refused('answer_unknown') : answer;
    }
    case 'too_long':
      return refused('answer_too_long');
    case 'closed':
      return refused('cut_off');
    case 'timed_out':
      return refused('timed_out');
    case 'no_socket':
    case 'connect_failed':
      return { outcome: 'unavailable', reason: heard.heard };
  }
}

type Unheard = Exclude<Heard, { heard: 'words' }>;

function pingFailure({
  heard,
}: Unheard): 'no_socket' | 'connect_failed' | 'not_answering' | 'answer_unknown' {
  if (heard === 'too_long') return 'answer_unknown';
  return heard === 'closed' || heard === 'timed_out' ? 'not_answering' : heard;
}

/**
 * Sends the bytes in frames, each after the scanner took the one before. Says no when the
 * source failed or did not hold exactly this many: a file that changes under the scan is not
 * scanned.
 */
async function sendStream(
  socket: Socket,
  bytes: AsyncIterable<Uint8Array> | Uint8Array,
  size: number,
): Promise<boolean> {
  let sent = 0;
  try {
    if (!(await write(socket, command('INSTREAM')))) return false;
    for await (const piece of bytes instanceof Uint8Array ? [bytes] : bytes) {
      sent += piece.length;
      if (sent > size) return false;
      // An empty piece gives no frame: one of length 0 would end the stream.
      for (let at = 0; at < piece.length; at += frameLimit) {
        const frame = piece.subarray(at, at + frameLimit);
        const length = new Uint8Array(4);
        new DataView(length.buffer).setUint32(0, frame.length);
        if (!(await write(socket, length, frame))) return false;
      }
    }
  } catch {
    return false;
  }
  return sent === size;
}
