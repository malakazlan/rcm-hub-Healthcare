import { catalogue } from '@rcm/catalogue';
import { openDatabase, openResolver, type Database, type Reach, type Resolver } from '@rcm/data';
import { dispatcher, unrecordedTo } from '@rcm/dispatcher';
import {
  directoryQuarantine,
  pageCache,
  placeNotKnown,
  removeLeftDrawings,
  type PagePorts,
} from '@rcm/file-service';
import { createLogger, processOutput } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { sandboxFor, type Sandbox } from '@rcm/sandbox';
import { tables } from '@rcm/schema';
import type { FastifyInstance } from 'fastify';
import { actionsWith } from './actions.ts';
import { createApp } from './app.ts';
import { keyPorts, type KeyPorts } from './key-ports.ts';
import type { Operations } from './operation-route.ts';
import { operationsWith } from './operations.ts';
import { readiness } from './readiness.ts';
import { stillLive } from './session-gate.ts';
import { localAddress, settingsOf, withCode, type Settings } from './settings.ts';

/** How long a stop waits for the requests that run, in milliseconds. */
export const defaultStopLimit = 20_000;
/** How long the database has to answer whether it is there. */
const readyLimit = 1000;
/**
 * How long a stop waits for the database once the requests are over, in milliseconds. A
 * connection whose database fell silent is never given back. So a stop lasts the limit
 * above, these two seconds and `flushLimit` at most: 23 seconds.
 */
const databaseLimit = 2000;
/** How long a stop waits for its last line to be written. */
const flushLimit = 1000;

/**
 * For the tests, which need what no module has yet, and a stop that does not last. No
 * setting of the environment reaches any of it.
 */
export interface ServeOptions {
  addRoutes?: (app: FastifyInstance, database: Database | null) => void;
  stopLimit?: number;
  /** In place of the operations of the product. */
  operations?: readonly unknown[];
  /** In place of the actions of the product. */
  actions?: readonly unknown[];
  /** In place of the cookie of a session and all that is asked beside it. */
  tokenOf?: Operations['tokenOf'];
  /** In place of the one that the settings name, or beside a `tokenOf`, which has none. */
  resolver?: Resolver | undefined;
  /** In place of the keys of the key service. */
  filePorts?: KeyPorts;
}

/** Runs the server until a stop signal. A setting that is wrong ends it before it starts. */
export async function serve(
  env: NodeJS.ProcessEnv,
  {
    addRoutes = () => undefined,
    stopLimit = defaultStopLimit,
    operations,
    actions,
    tokenOf,
    resolver: given,
    filePorts,
  }: ServeOptions = {},
): Promise<void> {
  const state: {
    /** The status the process ends with. */
    status: 0 | 1;
    isStopping: boolean;
    hasFailed: boolean;
    listening: Promise<void> | null;
    /** Null until there is something to stop. */
    stop: (() => Promise<void>) | null;
  } = { status: 0, isStopping: false, hasFailed: false, listening: null, stop: null };
  // A server that cannot write its log does not serve.
  const output = processOutput(() => {
    state.status = 1;
    void state.stop?.();
  });
  // A build that is refused below is not written: the log drops it by the same rule.
  const log = createLogger({ service: 'api', build: env.BUILD ?? 'dev' }, output.write);
  let settings: Settings;
  let pages: PagePorts | null;
  try {
    settings = settingsOf(env);
    pages = pagePorts(settings);
  } catch (error) {
    log.error('error.unhandled', error);
    process.exitCode = 1;
    return;
  }
  const { files, downloads, profile, acceptedHashes } = settings;
  const { keys, hashKeys, close: closeKeys } = keyPorts(settings.keys, log.warn);
  const ports = files && {
    ...(filePorts ?? { keys, hashKeys }),
    store: directoryStore(files.store),
    quarantine: directoryQuarantine(files.quarantine),
    acceptedHashes,
    // What tells where a call comes from is to stand here. Until then no document leaves.
    whereFrom: placeNotKnown,
    pages,
    logger: log,
  };
  const registry = catalogue(
    operations ?? operationsWith(ports),
    actions ?? actionsWith(ports !== null),
  );
  if (!registry.ok) {
    // A problem quotes its entry, so the log is told how many there are and no more.
    const error = withCode('catalogue.refused', 'an operation is not declared as it has to be');
    log.error('catalogue.refused', error, { count: registry.problems.length });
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
  // Whoever gives a `tokenOf` says itself who calls.
  const sessions = tokenOf === undefined ? settings.sessions : null;
  const resolver =
    given ??
    (sessions === null || settings.resolver === null
      ? null
      : openResolver(settings.resolver.address, settings.resolver));
  /** Both ways to the database are asked at once, and the first that is away says why. */
  const reach = async (one: Database): Promise<Reach> => {
    const all = await Promise.all([one.reach(readyLimit), resolver?.reach(readyLimit)]);
    return all.find((answer) => answer?.reached === false) ?? { reached: true };
  };
  const app = createApp(
    log,
    settings.build,
    database === null
      ? {}
      : {
          isReady: readiness(log, () => reach(database)),
          operations: {
            ...dispatcher({ registry, database, logger: log }),
            tokenOf,
            ...(resolver && { stillLive: stillLive(resolver, registry, log) }),
          },
          uploads: files !== null,
          downloads,
          pages,
          sessions,
          proxyHops: settings.proxyHops,
        },
  );

  /** One stop, whoever asks for it and how often. It ends the process and never rejects. */
  const stop = async (): Promise<void> => {
    if (state.isStopping) return;
    state.isStopping = true;
    try {
      // Closed while it begins to listen, it would fail; how that ends is told by its caller.
      await state.listening?.catch(() => undefined);
      await close(app, stopLimit);
      // After the last request, which may have waited for a key.
      closeKeys();
      await within(databaseLimit, Promise.all([database?.end(), resolver?.close()]));
    } catch (error) {
      fail(error);
    }
    log.info('service.stop');
    await within(flushLimit, output.flushed());
    // Said, not left to the runtime: work of a request that was closed may still run, and
    // a process that ends by itself gives up its signal handlers before it is gone.
    process.exit(state.status);
  };
  state.stop = stop;
  /** Tells of the first failure alone, so that telling can never be what fails again. */
  const fail = (error: unknown): void => {
    state.status = 1;
    if (!state.hasFailed) {
      state.hasFailed = true;
      log.error('error.unhandled', error);
    }
    void stop();
  };
  // Without this, Node prints the error with its message, which can hold what was sent.
  process.on('uncaughtException', fail);
  // For the whole life of the process: one that is not heard would end it at once.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

  addRoutes(app, database);
  state.listening = listen(app, settings.port, settings.host);
  await state.listening;
  log.info('service.start');
  // Without a database no operation runs, those of the files neither.
  if (files === null || database === null) log.info('files.off');
  else {
    log.info('files.on', { profile });
    log.warn('files.location_unknown');
  }
}

/** What the pictures of pages are drawn with. Outside of `dev` a child runs in its jail alone. */
function pagePorts({ pages, profile }: Settings): PagePorts | null {
  if (pages === null) return null;
  const { cache, cacheBytes, sandboxRoot, child } = pages;
  let sandbox: Sandbox;
  try {
    sandbox = sandboxFor(profile, sandboxRoot, 'python');
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'sandbox.nsjail_missing') throw error;
    throw withCode('setting.rcm_nsjail', 'set RCM_NSJAIL to the program of the jail');
  }
  removeLeftDrawings(sandboxRoot);
  return {
    cache: pageCache({ directory: cache, bytes: cacheBytes }),
    ...{ sandboxRoot, child, sandbox },
  };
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
    const { code, syscall } = error as NodeJS.ErrnoException;
    if (code === 'EADDRINUSE') {
      throw withCode('port.taken', 'another program uses the port of PORT');
    }
    if (syscall === 'listen') {
      throw withCode('listen.failed', 'this computer cannot listen at LISTEN_HOST and PORT');
    }
    throw error;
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
async function within(limit: number, work: Promise<unknown>): Promise<void> {
  const over = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    over.resolve(undefined);
  }, limit);
  await Promise.race([work, over.promise]);
  clearTimeout(timer);
}
