import { Socket } from 'node:net';
import { Client, DatabaseError } from 'pg';

export interface ConnectionOptions {
  /** How long the server may take to let the client in. */
  connectWithinMs?: number;
  /** Cuts the connection when it is aborted, whatever the connection is doing. */
  signal?: AbortSignal | undefined;
}

/** The server was not there, did not answer in time, or could not be understood. */
export class NotReached extends Error {}

/**
 * An open connection, or an error and no connection: one that failed halfway would keep
 * the program running until the server closes it. A `DatabaseError` is the server's own
 * refusal; everything else is `NotReached`.
 */
export async function openClient(
  url: string,
  { connectWithinMs = 10_000, signal }: ConnectionOptions = {},
): Promise<Client> {
  signal?.throwIfAborted();
  const socket = new Socket();
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: connectWithinMs,
    stream: () => socket,
  });
  // A connection that breaks says so on the next statement; without a listener it would
  // end the process beside that error.
  client.on('error', () => undefined);
  signal?.addEventListener('abort', () => socket.destroy(), { once: true });
  try {
    await client.connect();
    return client;
  } catch (error) {
    socket.destroy();
    if (error instanceof DatabaseError) throw error;
    throw new NotReached('the database could not be reached', { cause: error });
  }
}
