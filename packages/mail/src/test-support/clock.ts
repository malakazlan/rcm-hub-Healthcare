import type { StartTimer } from '../port.ts';

export interface TestClock {
  now: () => number;
  startTimer: StartTimer;
  /** Moves the time on, runs each timer when its time comes, and lets what waited go on. */
  pass: (ms: number) => Promise<void>;
  /** Sets the time alone; no timer runs. */
  setTo: (instant: number) => void;
  /** How many timers wait. */
  waiting: () => number;
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function testClock(start: number): TestClock {
  let time = start;
  const timers = new Set<{ due: number; work: () => void }>();
  return {
    now: () => time,
    startTimer(work, ms) {
      const timer = { due: time + ms, work };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    async pass(ms) {
      const end = time + ms;
      await settled();
      for (;;) {
        const [next] = [...timers].sort((one, other) => one.due - other.due);
        if (next === undefined || next.due > end) break;
        timers.delete(next);
        time = next.due;
        next.work();
        await settled();
      }
      time = end;
    },
    setTo(instant) {
      time = instant;
    },
    waiting: () => timers.size,
  };
}
