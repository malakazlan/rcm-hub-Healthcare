import { stepKinds as productKinds, type StepKind } from '@rcm/catalogue';
import { openQueue, type QueueDatabase } from '@rcm/data';
import { createLogger, processOutput } from '@rcm/logger';
import { stateFile, within, type StateFile } from '@rcm/work-channel';
import { callsTo } from './calls.ts';
import { linkTo, type Link } from './runner-link.ts';
import { settingsOf, type Settings } from './settings.ts';

/** As many connections as the login has in all. */
export const connections = 3;
/** How often the queue is swept and its jobs settled, and how many one call ends. */
const keepEvery = 5000;
const mostKept = 100;
/** How often the program says in its file whether it works. */
const sayEvery = 5000;
/** How long a stop waits for the calls that run, for the database, and for the last line. */
const callLimit = 5000;
const databaseLimit = 1000;
const flushLimit = 1000;

/** For the tests, whose database has no certificates. No setting reaches any of it. */
export interface ServeOptions {
  open?: (address: string) => QueueDatabase;
  /** In place of the step kinds of the product. */
  stepKinds?: readonly StepKind[];
}

/** Runs the taker until a stop signal. A setting that is wrong ends it before it starts. */
export function serve(
  env: NodeJS.ProcessEnv,
  {
    open = (address) => openQueue(address, { connections }),
    stepKinds = productKinds,
  }: ServeOptions = {},
): void {
  let status = 0;
  let isStopping = false;
  let hasStarted = false;
  /** What there is to end, as soon as there is any. */
  const own: { links: Link[]; queue?: QueueDatabase; state?: StateFile } = { links: [] };
  // A taker that cannot write its log does not go on.
  const output = processOutput(() => {
    status = 1;
    void stop();
  });
  const log = createLogger({ service: 'taker', build: env.BUILD ?? 'dev' }, output.write);

  async function stop(): Promise<void> {
    if (isStopping) return;
    isStopping = true;
    await within(callLimit, Promise.all([kept, ...own.links.map((link) => link.stop())]));
    if (own.queue !== undefined) await within(databaseLimit, own.queue.close());
    own.state?.remove();
    if (hasStarted) log.info('service.stop');
    await within(flushLimit, output.flushed());
    process.exit(status);
  }
  let kept: Promise<void> = Promise.resolve();
  let hasFailed = false;
  /** Tells of the first failure alone. */
  const fail = (error: unknown): void => {
    status = 1;
    if (!hasFailed) log.error('error.unhandled', error);
    hasFailed = true;
    void stop();
  };
  // Without this, Node prints the error with its message.
  process.on('uncaughtException', fail);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

  let settings: Settings;
  const calls = callsTo(log);
  try {
    settings = settingsOf(env);
    own.state = stateFile(settings.stateFile);
  } catch (error) {
    fail(error);
    return;
  }
  const queue = open(settings.database);
  own.queue = queue;
  own.links = settings.runners.map((at) =>
    linkTo({ at, queue, calls, kinds: stepKinds, firmCaps: settings.firmCaps, log }),
  );
  const { state } = own;
  setInterval(() => {
    if (!isStopping) state.write(calls.isAnswered());
  }, sayEvery);

  /** Every few seconds, and at once while a call ended as many as it may. */
  async function keep(): Promise<void> {
    const works = [
      ['queue.sweep', queue.sweep],
      ['queue.job_settle', queue.settle],
      ['queue.platform_job_settle', queue.settlePlatform],
    ] as const;
    for (const [op, work] of works) {
      let ended = mostKept;
      while (ended === mostKept && !isStopping) {
        ended = await calls.ask(op, () => work(mostKept), 0);
      }
    }
  }
  /** One after the other: a slow one delays the next and does not meet it. */
  const again = (): void => {
    const begun = performance.now();
    kept = keep().then(() => {
      if (!isStopping) setTimeout(again, Math.max(begun + keepEvery - performance.now(), 0));
    }, fail);
  };
  again();
  hasStarted = true;
  log.info('service.start');
}
