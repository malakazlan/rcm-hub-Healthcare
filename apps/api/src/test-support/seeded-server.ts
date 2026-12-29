import { setTimeout as pause } from 'node:timers/promises';
import { openResolver } from '@rcm/data';
import { serve, type ServeOptions } from '../serve.ts';
import { sampleActions, sampleOperations, sampleTokenOf, waits } from './samples.ts';
import { memoryKeys } from './uploads.ts';

const {
  TEST_STOP_LIMIT: limit,
  TEST_SIGNAL_AT: signalAt,
  TEST_CLOSE: closing,
  TEST_OPERATIONS: operations = 'none',
  TEST_RESOLVER: resolver,
} = process.env;
// Windows cannot send a stop signal to another process without ending it at once.
const signal = (name: 'SIGINT' | 'SIGTERM' = 'SIGTERM'): boolean => process.emit(name);
let begun = 0;
const letGo = Promise.withResolvers<undefined>();
/** By default the server has the operations of the product, and nobody is signed in. */
const operationsOf: Record<string, ServeOptions> = {
  none: {},
  samples: { operations: sampleOperations, actions: sampleActions, tokenOf: sampleTokenOf },
  // The operations of the product for people of the tests, without a key client and with one.
  product: { tokenOf: sampleTokenOf },
  'product with keys': { tokenOf: sampleTokenOf, filePorts: memoryKeys },
  // Two entries that are no operations, one with a text that is not to be written.
  wrong: {
    operations: [...sampleOperations, { name: 'Not A Name' }, null],
    actions: sampleActions,
  },
  // Two actions that are none, beside operations that are right.
  'wrong actions': {
    operations: sampleOperations,
    actions: [...sampleActions, { code: 'Not A Code' }, null],
  },
};

// The real server with a few more routes, for what no route of its own does yet.
await serve(process.env, {
  ...operationsOf[operations],
  // The database of the tests has no certificates, which the setting asks for.
  ...(resolver !== undefined && { resolver: openResolver(resolver, { connections: 5 }) }),
  ...(limit === undefined ? {} : { stopLimit: Number(limit) }),
  addRoutes: (app, database) => {
    // Fails with what it was sent, as a careless handler would.
    app.post('/people/:member', { config: { op: 'person.fail' } }, (request) => {
      throw new Error(JSON.stringify([request.url, request.headers, request.params, request.body]));
    });
    // Gives the stop signals: all that a person or a system may send, one after the other.
    app.post('/stop', { config: { op: 'service.stop' } }, () => {
      signal();
      signal();
      signal('SIGINT');
      return {};
    });

    app.get('/begun', () => ({ begun: begun + waits.begun }));
    // Works for a while, and then still needs the database.
    app.get('/work', { config: { op: 'sample.work' } }, async () => {
      begun += 1;
      await pause(800);
      signal();
      return { reached: await database?.reachable(1000) };
    });
    // Never ends, and keeps the process awake.
    app.get('/endless', { config: { op: 'sample.endless' } }, async () => {
      begun += 1;
      await new Promise(() => setInterval(() => undefined, 1000));
    });
    // Waits for the database as long as the database lets it.
    app.get('/scope', { config: { op: 'sample.scope' } }, async () => {
      begun += 1;
      return database?.inScope('of nobody', () => Promise.resolve(0));
    });
    // Has a connection of the database until it is told to let it go.
    app.get('/hold', { config: { op: 'sample.hold' } }, async (request) =>
      database?.inScope(String(request.headers.authorization), async () => {
        begun += 1;
        await letGo.promise;
        return 0;
      }),
    );
    app.post('/let-go', () => {
      letGo.resolve(undefined);
      return {};
    });
    // An act whose action the database does not know: no event of it can be written.
    app.post('/act', { config: { op: 'sample.act' } }, async (request) =>
      database?.act(
        String(request.headers.authorization),
        { action: 'sample.unknown', subject: { record: { type: 'note', id: 'of the act' } } },
        (tx) => tx.audit(),
      ),
    );

    // Two failures that nobody took, one after the other.
    app.post('/fail-twice', { config: { op: 'sample.fail' } }, () => {
      for (const at of [1, 2]) {
        setImmediate(() => {
          throw new Error(`failure ${String(at)}`);
        });
      }
      return {};
    });
    if (closing === 'fails') {
      app.addHook('onClose', () => Promise.reject(new Error('it does not close')));
    }

    // The other signal, alone.
    if (signalAt === 'routes') signal('SIGINT');
    if (signalAt === 'ready') app.addHook('onReady', () => void signal());
    if (signalAt === 'listen') app.addHook('onListen', () => void signal());
  },
});
