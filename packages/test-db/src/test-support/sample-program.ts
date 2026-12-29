// Says one line, and ends with a status of its own when it is asked to.
// eslint-disable-next-line rcm/log-calls -- a program of a test, whose line is what the test reads
process.stdout.write(`${process.env.SAID ?? ''} ${String(process.env.OF_THE_TEST)}\n`);
process.on('SIGTERM', () => process.exit(7));
setInterval(() => undefined, 1000);
