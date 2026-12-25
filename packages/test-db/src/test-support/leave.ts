import { writeFileSync } from 'node:fs';
import { startServer } from '../index.ts';

// A test process that ends without stopping its server, in the way its first argument
// names. It leaves the name of its container in the file of its second argument.
const [how = '', nameFile = ''] = process.argv.slice(2);
if (how === 'no-runtime') startServer({ cli: 'no-such-container-program' });

const server = startServer();
writeFileSync(nameFile, server.container);
if (how === 'signal') process.emit('SIGTERM');
else process.exit(0);
