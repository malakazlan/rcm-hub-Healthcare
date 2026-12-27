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

/** The connection leads to another database than the one that the work is for. */
export class AnotherDatabase extends Error {
  constructor(name: string, wanted: string) {
    super(`this is the database ${name}, and the command is for ${wanted}`);
  }
}

/**
 * Asks a connection for the name of its database, before anything else is sent on it. Each
 * connection is asked by itself: two that begin at one address can lead to two databases,
 * and what a migration makes in the wrong one cannot be taken back.
 */
export async function askDatabase(client: Client, wanted: string): Promise<void> {
  const { rows } = await client.query<{ name: string }>(
    'SELECT pg_catalog.current_database() AS name',
  );
  const name = rows[0]?.name ?? '';
  if (name !== wanted) throw new AnotherDatabase(name, wanted);
}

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
