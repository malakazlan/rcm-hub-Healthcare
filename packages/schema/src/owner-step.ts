import { openClient, type ConnectionOptions } from './connection.ts';
import { isMigrationLogin, NotTheMigrationLogin, waitForOtherRun } from './migrate.ts';

/** One statement of the step, its values apart from its text. */
export type StepQuery = <Row>(text: string, values?: readonly unknown[]) => Promise<Row[]>;

export interface StepOptions extends ConnectionOptions {
  /** How long the step waits for a migration run or another step to end. */
  waitForRunMs?: number;
}

/**
 * One transaction as the owner of tables, for what a release writes and no role that logs
 * in may. Only the migration login takes such a step, and never beside a migration run or
 * another step. What the work throws ends the connection, and with it all it wrote.
 */
export async function asTablesOwner<T>(
  url: string,
  work: (query: StepQuery) => Promise<T>,
  { waitForRunMs = 10 * 60_000, ...connection }: StepOptions = {},
): Promise<T> {
  const client = await openClient(url, connection);
  try {
    if (!(await isMigrationLogin(client))) throw new NotTheMigrationLogin();
    await waitForOtherRun(client, waitForRunMs);
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE rcm_owner_tables');
    const answer = await work(
      async <Row>(text: string, values: readonly unknown[] = []) =>
        (await client.query(text, [...values])).rows as Row[],
    );
    // After a statement that failed, COMMIT undoes everything and is no error: it says so.
    const { command } = await client.query('COMMIT');
    if (command !== 'COMMIT') throw new Error('the step was undone: a statement in it failed');
    return answer;
  } finally {
    await client.end();
  }
}
