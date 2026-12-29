/**
 * The runner's work: it says how many places it has, runs the steps that the taker sends,
 * and says how each ended. Whoever is connected sends steps and nothing else, and a step is
 * proved to the database by its token.
 */
import { createServer, type Server } from 'node:net';
import type { Lease } from '@rcm/data';
import type { StepOutcome } from '@rcm/dispatcher';
import {
  channelOn,
  encoded,
  tokenOf,
  type Channel,
  type Hello,
  type StepMessage,
} from '@rcm/work-channel';

/** How often a runner says how many places are free, in milliseconds. */
const beatEvery = 5000;

export interface RunnerOptions {
  word: Hello['word'];
  /** The codes of the step kinds that it can run. */
  kinds: string[];
  places: number;
  run: (step: Lease) => Promise<StepOutcome>;
  /** Told, once a connection, why it was closed for what came on it. */
  onRefused: (reason: string) => void;
}
export interface Runner {
  server: Server;
  /** The leases of the steps that run. */
  leases: () => Lease[];
  /** Takes nothing more, and ends when nothing runs. */
  drained: () => Promise<void>;
  /** Closes the connection and the socket. */
  close: () => void;
}

export function runnerOf({ word, kinds, places, run, onRefused }: RunnerOptions): Runner {
  const hello: Hello = { t: 'hello', v: 1, word, kinds, free: places };
  // Said now, and not when the taker is there: a list that no line holds.
  encoded(hello);
  const running = new Map<string, Lease>();
  let isStopping = false;
  let current: Channel | undefined;
  let onEmpty = (): void => undefined;

  const free = (): number => (isStopping ? 0 : places - running.size);
  const beat = (): void => {
    current?.send({ t: 'beat', free: free() });
  };

  async function work(from: Channel, step: StepMessage): Promise<void> {
    const { id } = step;
    if (free() === 0 || running.has(id)) {
      from.send({ t: 'end', id, outcome: 'refused', free: free() });
      return;
    }
    const lease = { step: id, token: tokenOf(step) };
    running.set(id, lease);
    // `unknown`: what threw here says nothing of the step, whose lease runs out.
    const { outcome } = await run(lease).catch(() => ({ outcome: 'unknown' as const }));
    running.delete(id);
    lease.token.fill(0);
    // On the connection it came on, or nowhere: another taker knows nothing of this step.
    from.send({ t: 'end', id, outcome, free: free() });
    if (running.size === 0) onEmpty();
  }

  const server = createServer((socket) => {
    if (current !== undefined || isStopping) {
      socket.on('error', () => undefined);
      socket.destroy();
      return;
    }
    const channel = channelOn(socket, 'taker', {
      onMessage: (message) => void work(channel, message),
      onClosed: (why) => {
        current = undefined;
        if (why !== 'ended' && why !== 'lost') onRefused(why);
      },
    });
    current = channel;
    channel.send(hello);
    // All its places are in the hello. Some may be taken, by steps of an earlier connection.
    beat();
  });
  const beating = setInterval(beat, beatEvery);

  return {
    server,
    leases: () => [...running.values()],
    drained: () => {
      isStopping = true;
      beat();
      return new Promise((resolve) => {
        onEmpty = resolve;
        if (running.size === 0) resolve();
      });
    },
    close: () => {
      clearInterval(beating);
      current?.end();
      server.close();
    },
  };
}
