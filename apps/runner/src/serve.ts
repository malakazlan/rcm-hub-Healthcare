import { rmSync } from 'node:fs';
import { catalogue, stepKinds as productKinds, type StepKind } from '@rcm/catalogue';
import { DatabaseError, openDatabase, type DatabaseOptions, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo, type StepDispatcher } from '@rcm/dispatcher';
import { createLogger, processOutput } from '@rcm/logger';
import { actions as productActions, operations as productOperations } from '@rcm/product-lists';
import { tables } from '@rcm/schema';
import { stateFile, within, withCode, type StateFile } from '@rcm/work-channel';
import { reachability } from './reachability.ts';
import { runnerOf, type Runner } from './runner.ts';
import { settingsOf } from './settings.ts';
import { listenAt } from './socket.ts';

/** How long a stop waits for the steps that run, for the database, and for the last line. */
const stepLimit = 25_000;
const databaseLimit = 1000;
const flushLimit = 1000;
/** How often the leases of the steps that run are extended: three times in the life of one. */
const extendEvery = 30_000;
/** How often the database is asked whether it is there, and how long it has to answer. */
const askEvery = 5000;
const answerLimit = 1000;
/** What a stop ends with that left steps behind. */
const cutOff = 143;
/** No runner has a child program yet, so it can run only the steps that need none. */
const runtime = 'none';

/** For the tests, which need what no module has yet. No setting reaches any of it. */
export interface ServeOptions {
  open?: (options: DatabaseOptions) => StepDatabase;
  /** In place of the lists of the product. */
  operations?: readonly unknown[];
  actions?: readonly unknown[];
  stepKinds?: readonly StepKind[];
  /** What runs a step, around the dispatcher's own. */
  around?: (run: StepDispatcher['dispatchStep']) => StepDispatcher['dispatchStep'];
}

/** Runs the runner until a stop signal. A setting that is wrong ends it before it starts. */
export async function serve(
  env: NodeJS.ProcessEnv,
  {
    open = openDatabase,
    operations = productOperations,
    actions = productActions,
    stepKinds = productKinds,
    around = (run) => run,
  }: ServeOptions = {},
): Promise<void> {
  const state = { status: 0, isStopping: false, hasStarted: false, hasFailed: false };
  /** What there is to end, as soon as there is any. */
  const own: { runner?: Runner; socket?: string; database?: StepDatabase; file?: StateFile } = {};
  // A runner that cannot write its log runs no step more.
  const output = processOutput(() => {
    state.status = 1;
    void stop();
  });
  const log = createLogger({ service: 'runner', build: env.BUILD ?? 'dev' }, output.write);

  async function stop(): Promise<void> {
    if (state.isStopping) return;
    state.isStopping = true;
    const { runner, socket, database, file } = own;
    if (runner !== undefined) {
      const isDone = await within(stepLimit, runner.drained());
      if (!isDone && state.status === 0) state.status = cutOff;
      runner.close();
    }
    if (socket !== undefined) rmSync(socket, { force: true });
    if (database !== undefined) await within(databaseLimit, database.end());
    file?.remove();
    if (state.hasStarted) log.info('service.stop');
    await within(flushLimit, output.flushed());
    process.exit(state.status);
  }
  /** Tells of the first failure alone. */
  const fail = (error: unknown): void => {
    if (!state.hasFailed) log.error('error.unhandled', error);
    state.status = 1;
    state.hasFailed = true;
    void stop();
  };
  // Without this, Node prints the error with its message.
  process.on('uncaughtException', fail);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

  try {
    const settings = settingsOf(env);
    const { word, places, connections, socket } = settings;
    const registry = catalogue(operations, actions);
    if (!registry.ok) {
      throw withCode('catalogue.refused', 'an operation is not declared as it has to be');
    }
    const file = stateFile(settings.stateFile);
    own.file = file;
    const database = open({
      connectionString: settings.database,
      tables,
      connections,
      onUnrecorded: unrecordedTo(log),
    });
    own.database = database;
    const dispatchStep = around(dispatcher({ registry, database, logger: log }).dispatchStep);
    /** Whether the last extension of the leases found no connection. */
    let wasBusy = false;
    const reached = reachability(
      log,
      () => database.reach(answerLimit),
      () => wasBusy || runner.leases().length === places,
    );
    const runner: Runner = runnerOf({
      word,
      kinds: stepKinds
        .filter(
          ({ of, role, runtime: needs }) => of === 'firm' && role === word && needs === runtime,
        )
        .map(({ code }) => code),
      places,
      run: async (step) => {
        const outcome = await dispatchStep(step);
        if (outcome.outcome !== 'unknown') reached.answered();
        return outcome;
      },
      onRefused: (reason) => {
        log.warn('channel.refused', { component: word, reason });
      },
    });
    await listenAt(runner.server, socket);
    own.runner = runner;
    own.socket = socket;

    const extend = async (): Promise<void> => {
      const leases = runner.leases();
      const fields = { component: word, count: leases.length };
      try {
        // What each came to is not looked at: the step's own transaction decides.
        await database.extendLeases(leases);
        wasBusy = false;
      } catch (error) {
        const reason = error instanceof DatabaseError ? error.kind : 'defect';
        wasBusy = reason === 'busy';
        if (wasBusy) log.warn('leases.not_extended', { ...fields, reason });
        else log.error('leases.not_extended', error, { ...fields, reason });
      }
    };
    setInterval(() => void extend(), extendEvery);
    const ask = async (): Promise<void> => {
      const isReady = await reached.ask();
      if (!state.isStopping) file.write(isReady);
    };
    setInterval(() => void ask(), askEvery);
    void ask();
    state.hasStarted = true;
    log.info('service.start');
  } catch (error) {
    fail(error);
  }
}
