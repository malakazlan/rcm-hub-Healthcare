import type { MessagePort } from 'node:worker_threads';
import type { Ended } from './removal.ts';

/** What the thread of a test and the worker that holds its program say to each other. */

/** Where each number is in the memory that the two threads share. */
export const places = {
  /** Goes up each time that the worker has something to see: this is what is waited on. */
  turn: 0,
  /** The number of the held program while it runs, and 0 before and after. */
  pid: 1,
  /** 1 once the held program has ended and all it printed was read. */
  isOver: 2,
} as const;

export interface WorkerInput {
  cli: string;
  container: string;
  port: MessagePort;
  shared: Int32Array;
}

/** A call is given first, and runs when it is told to. `marker` is its own, and is random. */
export type Asked = { marker: string; options: string[]; text: string } | { run: string } | 'end';

/** That the text of the call lies ready, and then how its psql ended. */
export type Reply = 'ready' | Ended;
