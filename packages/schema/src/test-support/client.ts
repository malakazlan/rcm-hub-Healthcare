import { Client, type DatabaseError } from 'pg';

/** One connection, closed whatever happens. */
export async function connected<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** One transaction, rolled back: nothing a test does in it stays. */
export async function inTransaction<T>(client: Client, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    return await work();
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Inside a transaction: the code of the refusal, or the number of rows. The transaction goes on. */
export async function attempt(
  client: Client,
  statement: string | { text: string; values: unknown[] },
): Promise<string | number> {
  await client.query('SAVEPOINT attempt');
  try {
    const result = await client.query(statement);
    await client.query('RELEASE attempt');
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK TO attempt');
    return (error as DatabaseError).code ?? 'no code';
  }
}
