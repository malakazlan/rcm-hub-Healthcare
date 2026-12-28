import { writeFileSync } from 'node:fs';
import { startServer } from '../index.ts';

// A test process that has asked its server something, and then ends in the way its first
// argument names: by itself, or because of a signal. It leaves the name of its container in
// the file of its second argument.
const [how = '', nameFile = ''] = process.argv.slice(2);
const server = startServer();
writeFileSync(nameFile, server.container);
server.sql('postgres', 'SELECT 1');
if (how === 'stop') server.stop();
if (how === 'signal') {
  process.kill(process.pid, 'SIGTERM');
  // The signal is heard in a later turn.
  setTimeout(() => undefined, 60_000);
}
