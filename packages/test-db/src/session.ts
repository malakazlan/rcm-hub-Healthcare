import { randomBytes } from 'node:crypto';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { poolerPlace } from './pooler.ts';
import { runToEnd, type Ended, type Program } from './removal.ts';
import { CutOff, needsRuntime, printed } from './run.ts';
import { places, type Asked, type Reply, type WorkerInput } from './session-protocol.ts';

export const superuser = 'postgres';

/** The options of psql for `sql`: the first error ends it. */
export const asSuperuser = (database: string): string[] =>
  ['--username', superuser, '--host=127.0.0.1', '--dbname', database, '--no-psqlrc'].concat([
    '--quiet',
    '--tuples-only',
    '--no-align',
    '--set=ON_ERROR_STOP=1',
  ]);

/** The options of psql for `script`. */
export const asRole = (database: string, role: string, pooled = false): string[] =>
  ['--username', role, '--host=127.0.0.1', '--dbname', database, '--no-psqlrc']
    .concat([`--port=${String(pooled ? poolerPlace.listen.port : poolerPlace.server.port)}`])
    .concat(['--quiet', '--tuples-only', '--no-align']);

export interface Session {
  /** Runs psql with these options on this input, and returns what it printed. */
  psql: (options: string[], text: string) => string;
  /** Ends the session. What is asked after that goes the way of one program a call. */
  end: () => void;
}

/** Runs psql in a container with a program of its own for this one call. */
export function psqlOnce(cli: string, container: string, options: string[], text: string): string {
  const args = ['exec', '--interactive', '--user=root', container, 'psql', ...options];
  const { status, stdout, stderr, error } = runToEnd(cli, args, { input: text });
  // It may end before it has read all of the text: how it ended says why, and not that write.
  if (error && !('code' in error && error.code === 'EPIPE')) {
    throw new Error(needsRuntime, { cause: error });
  }
  return printed(`${cli} exec`, { status: status ?? -1, stdout, stderr });
}

/** One program that is held, and the worker that listens to it while this thread waits. */
interface Held {
  ask: (asked: Asked) => void;
  /** What it says to the call, that it is gone, or nothing when the time is over. */
  reply: (seconds: number) => Reply | 'gone' | undefined;
  end: () => void;
}

/** In seconds: a program that is ended by force is gone long before that. */
const toEnd = 10;

/** A worker that fails to load is not heard: after 70 s the call goes the old way. */
function hold(cli: string, container: string, programs: Set<Program>): Held {
  const { port1: port, port2 } = new MessageChannel();
  const shared = new Int32Array(new SharedArrayBuffer(4 * Object.keys(places).length));
  const worker = new Worker(new URL('./session-worker.ts', import.meta.url), {
    workerData: { cli, container, port: port2, shared } satisfies WorkerInput,
    transferList: [port2],
  });
  // A test process ends by itself with a session open.
  worker.unref();
  const program: Program = {
    kill: (signal) => {
      const pid = Atomics.load(shared, places.pid);
      try {
        if (pid > 0) process.kill(pid, signal);
      } catch {
        // It has ended since: who asks for this has more to remove.
      }
    },
  };
  programs.add(program);

  /** Waits until something is there, looking again each time that the worker has done something. */
  const until = <T>(seconds: number, look: () => T | undefined): T | undefined => {
    // Not the time of day, which a test may have stopped.
    const deadline = performance.now() + seconds * 1000;
    for (;;) {
      const turn = Atomics.load(shared, places.turn);
      const found = look();
      const left = deadline - performance.now();
      if (found !== undefined || left <= 0) return found;
      Atomics.wait(shared, places.turn, turn, left);
    }
  };
  const isGone = (): 'gone' | undefined =>
    Atomics.load(shared, places.isOver) === 1 ? 'gone' : undefined;
  return {
    ask: (asked) => {
      port.postMessage(asked);
    },
    reply: (seconds) =>
      until(seconds, () => {
        // In this order: what it said before its end is there when its end is seen.
        const gone = isGone();
        const received = receiveMessageOnPort(port) as { message: Reply } | undefined;
        return received?.message ?? gone;
      }),
    end: () => {
      port.postMessage('end' satisfies Asked);
      until(toEnd, isGone);
      programs.delete(program);
    },
  };
}

/**
 * A program in the container that is held from the first call on, and starts a psql of its own
 * for each call. So a call has a fresh psql on a fresh connection, and reads the text to its
 * end, as with a program of its own: what costs the time is the way into the container.
 */
export function openSession(
  cli: string,
  container: string,
  programs: Set<Program>,
  limits = { toStart: 60, toAnswer: 300 },
): Session {
  let held: Held | undefined;
  let isEnded = false;
  let calls = 0;
  const discard = (): void => {
    held?.end();
    held = undefined;
  };
  /** How the psql of the held program ended, or nothing if it is certain that it never ran. */
  const ended = (options: string[], text: string): Ended | undefined => {
    held ??= hold(cli, container, programs);
    calls += 1;
    const marker = `${String(calls)}-${randomBytes(16).toString('hex')}`;
    held.ask({ marker, options, text });
    // The text runs when it is told to, and not before: until then nothing can have run.
    if (held.reply(limits.toStart) !== 'ready') return undefined;
    held.ask({ run: marker });
    const reply = held.reply(limits.toAnswer);
    if (reply === 'gone') throw new CutOff(`${cli} exec was cut off`);
    if (typeof reply !== 'object') {
      throw new Error(
        `${cli} exec ${container} did not end within ${String(limits.toAnswer)} s, ` +
          `and was ended by force: ${text.slice(0, 80)}`,
      );
    }
    return reply;
  };
  /** The same, and a held program that did not answer is not asked again. */
  const answered = (options: string[], text: string): Ended | undefined => {
    let answer: Ended | undefined;
    try {
      answer = ended(options, text);
      return answer;
    } finally {
      if (answer === undefined) discard();
    }
  };
  return {
    psql: (options, text) => {
      // The held program reads the options of a call from one line.
      const isAsked = !isEnded && !options.some((option) => /[\n\0]/.test(option));
      const answer = isAsked ? answered(options, text) : undefined;
      if (answer === undefined) return psqlOnce(cli, container, options, text);
      return printed(`${cli} exec`, answer);
    },
    end: () => {
      isEnded = true;
      discard();
    },
  };
}
