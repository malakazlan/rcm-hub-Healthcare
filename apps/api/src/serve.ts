import { openDatabase, type Database } from '@rcm/data';
import { unrecordedTo } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { tables } from '@rcm/schema';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import { localAddress, settingsOf, withCode, type Settings } from './settings.ts';

/** How long a stop waits for the requests that run, in milliseconds. */
export const defaultStopLimit = 20_000;
/** How long the database has to answer whether it is there. */
const readyLimit = 1000;
/** How long what is left may keep the process alive once everything was closed. */
const lastWait = 1000;

/** For the tests, which need routes that no module has yet, and a stop that does not last. */
export interface ServeOptions {
  addRoutes?: (app: FastifyInstance, database: Database | null) => void;
  stopLimit?: number;
}

/** Runs the server until a stop signal. A setting that is wrong ends it before it starts. */
export async function serve(
  env: NodeJS.ProcessEnv,
  { addRoutes = () => undefined, stopLimit = defaultStopLimit }: ServeOptions = {},
): Promise<void> {
  // A build that is refused below is not written: the log drops it by the same rule.
  const log = createLogger({ service: 'api', build: env.BUILD ?? 'dev' });
  let settings: Settings;
  try {
    settings = settingsOf(env);
  } catch (error) {
    log.error('error.unhandled', error);
    process.exitCode = 1;
    return;
  }

  const database =
    settings.database === null
      ? null
      : openDatabase({
          connectionString: settings.database,
          tables,
          connections: settings.connections,
          onUnrecorded: unrecordedTo(log),
        });
  const app = createApp(
    log,
    settings.build,
    () => database?.reachable(readyLimit) ?? Promise.resolve(false),
  );

  const state: { isStopping: boolean; listening: Promise<void> | null } = {
    isStopping: false,
    listening: null,
  };
  const stop = async (): Promise<void> => {
    if (state.isStopping) return;
    state.isStopping = true;
    // Closed while it begins to listen, it would fail; how that ends is told by its caller.
    await state.listening?.catch(() => undefined);
    await close(app, stopLimit);
    // A connection whose database fell silent is never given back: it is not waited for.
    if (database !== null) await within(stopLimit, database.end());
    log.info('service.stop');
    // Work of a request that was closed may still run. It does not hold the process.
    setTimeout(() => process.exit(), lastWait).unref();
  };
  // Without this, Node prints the error with its message, which can hold what was sent.
  process.on('uncaughtException', (error) => {
    log.error('error.unhandled', error);
    process.exitCode = 1;
    void stop();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

  addRoutes(app, database);
  // A signal has come already: there is nothing to start.
  if (state.isStopping) return;
  state.listening = listen(app, settings.port, settings.host);
  await state.listening;
  log.info('service.start');
}

/** On this computer only, unless another address is given. */
export async function listen(
  app: FastifyInstance,
  port: number,
  host = localAddress,
): Promise<void> {
  try {
    await app.listen({ host, port });
  } catch (error) {
    const isTaken = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
    throw isTaken ? withCode('port.taken', 'another program uses the port of PORT') : error;
  }
}

/** Takes no more requests and lets those that run end; what still runs at the limit is cut. */
async function close(app: FastifyInstance, limit: number): Promise<void> {
  const timer = setTimeout(() => {
    app.server.closeAllConnections();
  }, limit);
  await app.close();
  clearTimeout(timer);
}

/** Waits for the work until the limit, and no longer. */
async function within(limit: number, work: Promise<void>): Promise<void> {
  const over = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    over.resolve(undefined);
  }, limit);
  await Promise.race([work, over.promise]);
  clearTimeout(timer);
}
