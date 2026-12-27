// Whether the server of this container answers: ends with 0 for a 200, and with 1 otherwise.
import { get } from 'node:http';
import process from 'node:process';

const end = (isWell) => process.exit(isWell ? 0 : 1);
get(
  { host: '127.0.0.1', port: process.env.PORT, path: '/healthz', timeout: 3000 },
  ({ statusCode }) => end(statusCode === 200),
)
  .on('timeout', () => end(false))
  .on('error', () => end(false));
