// Says one line, and ends with a status of its own when it is asked to. It listens before it
// speaks: a test may ask as soon as it has read the line.
process.on('SIGTERM', () => process.exit(7));
// eslint-disable-next-line rcm/log-calls -- a program of a test, whose line is what the test reads
process.stdout.write(`${process.env.SAID ?? ''} ${String(process.env.OF_THE_TEST)}\n`);
setInterval(() => undefined, 1000);
