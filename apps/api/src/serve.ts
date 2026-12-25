import { createLogger } from '@rcm/logger';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';

const defaultPort = '4100';

/** Runs the server until a stop signal. `addRoutes` is for the tests, which need a route that fails. */
export async function serve(
  env: NodeJS.ProcessEnv,
  addRoutes: (app: FastifyInstance) => void = () => undefined,
): Promise<void> {
  const build = env.BUILD ?? 'dev';
  const log = createLogger({ service: 'api', build });
  const app = createApp(log, build);
  addRoutes(app);

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await app.close();
    log.info('service.stop');
  };
  // Without this, Node prints the error with its message, which can hold what was sent.
  process.on('uncaughtException', (error) => {
    log.error('error.unhandled', error);
    process.exitCode = 1;
    void stop();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

  await listen(app, portOf(env.PORT ?? defaultPort));
  log.info('service.start');
}

/** On this computer only: nothing outside it reaches the server directly. */
export async function listen(app: FastifyInstance, port: number): Promise<void> {
  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (error) {
    const isTaken = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
    throw isTaken ? withCode('port.taken', 'another program uses the port of PORT') : error;
  }
}

function portOf(text: string): number {
  const port = Number(text);
  if (/^\d{1,5}$/.test(text) && port <= 65_535) return port;
  throw withCode('port.invalid', 'set PORT to a number up to 65535');
}

/** The log writes the code of an error and not its message. */
const withCode = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });
