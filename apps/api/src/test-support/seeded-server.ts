import { serve } from '../serve.ts';

// The real server with two more routes: one that fails with what it was sent, as a careless
// handler would, and one that gives the stop signal. Windows cannot send that signal to
// another process without ending it at once.
await serve(process.env, (app) => {
  app.post('/people/:member', { config: { op: 'person.fail' } }, (request) => {
    throw new Error(JSON.stringify([request.url, request.headers, request.params, request.body]));
  });
  app.post('/stop', { config: { op: 'service.stop' } }, () => {
    process.emit('SIGTERM');
    return {};
  });
});
