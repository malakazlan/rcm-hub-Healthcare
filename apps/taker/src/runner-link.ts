/**
 * The taker's side of one runner: the connection to it, how many places it has, and the
 * rounds in which steps are taken for it. The path of the socket says of which word the
 * runner is. What the runner says of itself can only take away from that.
 */
import { connect } from 'node:net';
import type { StepKind } from '@rcm/catalogue';
import type { QueueDatabase, TakenStep } from '@rcm/data';
import type { Logger } from '@rcm/logger';
import { channelOn, stepMessage, type FromRunner, type Hello } from '@rcm/work-channel';
import type { Calls } from './calls.ts';
import type { RunnerAt } from './settings.ts';

/** A runner that said nothing for so long is lost, in milliseconds. It says something every 5 s. */
const silence = 15_000;
/** How long the taker waits before it tries a lost runner again. */
const tryAgain = 1000;
/** How long the log is not told again of a runner whose connection was refused. */
const tellEvery = 60_000;
/** The waits between the rounds of a class: after one that took something, and after others. */
const waits = [250, 1000, 5000] as const;
/** How long a runner gets nothing after a step that it could do nothing with. */
const holdFor = 1000;
const inVain = ['unknown', 'again', 'refused'];
/** The most steps that one call takes. */
const mostOfACall = 10;
/** No runner has a child program yet, so only the steps that need none are taken. */
const runtime = 'none';

export interface LinkOptions {
  at: RunnerAt;
  queue: QueueDatabase;
  calls: Calls;
  /** Every kind of step that the code knows. */
  kinds: readonly StepKind[];
  firmCaps: ReadonlyMap<string, number>;
  log: Logger;
}
export interface Link {
  /** Takes no more, sends what a call that is under way still brings, and closes. */
  stop: () => Promise<void>;
}

/** One class of the runner's kinds, and when it is asked for next. */
interface Asked {
  of: string;
  kinds: string[];
  /** How many rounds in a row brought nothing: a place in `waits`. */
  empty: number;
  dueAt: number;
}

/** Keeps a connection to the runner until it is stopped. */
export function linkTo({ at, queue, calls, kinds, firmCaps, log }: LinkOptions): Link {
  const component = at.word;
  let isStopping = false;
  const stops = (): boolean => isStopping;
  /** Ends what is waited for, whatever it is. */
  let stir = (): void => undefined;
  /** The connection that there is: its rounds, and how it is closed. */
  let current: { rounds: () => Promise<void> | undefined; end: () => void } | undefined;
  let isLost = false;
  let refusedAt = -Infinity;

  /** The kinds of a hello that this runner may be given, by their class. */
  function askedFor(named: readonly string[]): Asked[] {
    const mayHave = kinds.filter(
      ({ code, of, role, runtime: needs }) =>
        named.includes(code) && of === 'firm' && role === at.word && needs === runtime,
    );
    const leftOut = new Set(named).size - mayHave.length;
    if (leftOut > 0) log.warn('queue.kind_left_out', { component, count: leftOut });
    const classes = Object.groupBy(mayHave, (kind) => kind.class);
    return Object.entries(classes).map(([of, its]) => ({
      of,
      kinds: its.map(({ code }) => code),
      empty: 0,
      dueAt: 0,
    }));
  }

  /** Waits until something stirs, or until `until` where that is a time. */
  async function sleep(stirred: Promise<undefined>, until: number): Promise<void> {
    if (until === Infinity) {
      await stirred;
      return;
    }
    let timer;
    const time = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(until - performance.now(), 0));
    });
    await Promise.race([stirred, time]);
    clearTimeout(timer);
  }

  /** One connection, from the try to its end. */
  async function connected(): Promise<void> {
    const socket = connect(at.path);
    let hello: Hello | undefined;
    const line = {
      isOpen: true,
      /**
       * How many steps of an earlier connection may still run there, at the most: nobody
       * says which, and nothing is known before the first word of the runner.
       */
      old: Infinity,
      /** The number of the runner, less what it was sent since it said it. */
      free: 0,
      /** Whether the next round asks for every class, whenever it is due. */
      atOnce: false,
      /** Before this nothing is taken. */
      heldUntil: 0,
    };
    /** The steps that it was sent and has not ended: more than once when a lease ran out. */
    const sent = new Map<string, number>();
    let rounds: Promise<void> | undefined;

    const over = Promise.withResolvers<undefined>();
    const quiet = setTimeout(() => {
      channel.cut();
    }, silence);
    const channel = channelOn(socket, 'runner', {
      onMessage: (message) => {
        quiet.refresh();
        const reason = heard(message);
        if (reason !== null) refuse(reason);
      },
      onClosed: (why) => {
        clearTimeout(quiet);
        line.isOpen = false;
        if (why !== 'ended' && why !== 'lost') tellRefused(why);
        if (!isLost && !stops()) log.warn('channel.lost', { component });
        isLost = true;
        stir();
        over.resolve(undefined);
      },
    });

    function tellRefused(reason: string): void {
      if (performance.now() - refusedAt < tellEvery) return;
      refusedAt = performance.now();
      log.warn('channel.refused', { component, reason });
    }
    function refuse(reason: string): void {
      tellRefused(reason);
      channel.cut();
    }

    /** Takes a message in, or says why the connection cannot stay. */
    function heard(message: FromRunner): string | null {
      if (message.t === 'hello') {
        if (hello !== undefined) return 'second_hello';
        if (message.word !== at.word) return 'other_word';
        hello = message;
        if (isLost) log.info('channel.back', { component });
        isLost = false;
        return null;
      }
      if (hello === undefined) return 'no_hello';
      if (message.free > hello.free) return 'too_many_places';
      if (message.t === 'end') {
        const times = sent.get(message.id);
        if (times === undefined) return 'step_not_sent';
        if (times === 1) sent.delete(message.id);
        else sent.set(message.id, times - 1);
        if (inVain.includes(message.outcome)) line.heldUntil = performance.now() + holdFor;
        line.atOnce = true;
      }
      line.free = message.free;
      line.old = Math.min(line.old, hello.free - message.free);
      // The first beat says how many of its places are free: before it nothing is taken.
      if (message.t === 'beat') rounds ??= taking(askedFor(hello.kinds), hello.free);
      stir();
      return null;
    }

    /** How many steps more the runner can have, by its word and by what it was sent. */
    const room = (places: number): number => {
      if (!line.isOpen) return 0;
      let running = 0;
      for (const times of sent.values()) running += times;
      return Math.min(line.free, places - running - line.old);
    };

    function hand({ id, token }: TakenStep): void {
      // The lease of a step that has no runner any more runs out.
      if (line.isOpen) {
        sent.set(id, (sent.get(id) ?? 0) + 1);
        line.free -= 1;
        channel.send(stepMessage(id, token));
      }
      token.fill(0);
    }

    async function round(asked: Asked, places: number): Promise<void> {
      const { of, kinds: codes } = asked;
      const n = Math.min(mostOfACall, room(places));
      const firmCap = firmCaps.get(of) ?? Math.max(1, Math.ceil(places / 2));
      const call = (): Promise<TakenStep[]> =>
        queue.take({ of, runtime, kinds: codes, n, firmCap });
      const taken = await calls.ask('queue.take', call, []);
      taken.forEach(hand);
      asked.empty = taken.length > 0 ? 0 : Math.min(asked.empty + 1, waits.length - 1);
      asked.dueAt = performance.now() + (waits[asked.empty] ?? 0);
    }

    async function taking(classes: Asked[], places: number): Promise<void> {
      while (line.isOpen && !stops()) {
        const stirred = Promise.withResolvers<undefined>();
        stir = () => {
          stirred.resolve(undefined);
        };
        if (performance.now() >= line.heldUntil && room(places) > 0) {
          const now = line.atOnce ? Infinity : performance.now();
          line.atOnce = false;
          for (const asked of [...classes]) {
            if (stops() || asked.dueAt > now || room(places) < 1) continue;
            await round(asked, places);
            // The one that was asked last is asked last again: none waits behind another for ever.
            classes.push(...classes.splice(classes.indexOf(asked), 1));
          }
        }
        // Without a place it waits for the runner's word, however long that takes.
        const due = line.atOnce ? 0 : Math.min(...classes.map(({ dueAt }) => dueAt));
        await sleep(stirred.promise, room(places) > 0 ? Math.max(due, line.heldUntil) : Infinity);
      }
    }

    current = { rounds: () => rounds, end: channel.end };
    await over.promise;
    await rounds;
  }

  const kept = (async () => {
    for (;;) {
      await connected();
      if (stops()) return;
      const stirred = Promise.withResolvers<undefined>();
      stir = () => {
        stirred.resolve(undefined);
      };
      await sleep(stirred.promise, performance.now() + tryAgain);
      if (stops()) return;
    }
  })();
  return {
    async stop() {
      isStopping = true;
      stir();
      await current?.rounds();
      current?.end();
      await kept;
    },
  };
}
