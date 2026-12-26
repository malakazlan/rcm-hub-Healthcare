import { writeSync } from 'node:fs';
import { DatabaseError, openDatabase, type Transaction } from '@rcm/data';
import { tables } from '@rcm/schema';

// Mounted into a container of the application image, where it says what a session may do.
const { RCM_DATABASE_URL: connectionString = '', TEST_TOKEN: token = '' } = process.env;
const database = openDatabase({ connectionString, tables, connections: 1 });

const answer = (as: string, work: (tx: Transaction) => Promise<unknown>): Promise<unknown> =>
  database.inScope(as, work).catch((error: unknown) => {
    if (error instanceof DatabaseError) return error.kind;
    throw error;
  });

const said = {
  firms: await answer(token, (tx) => tx.query('SELECT id FROM identity.firm')),
  written: await answer(token, (tx) => tx.query("UPDATE identity.firm SET state = 'closed'")),
  nobody: await answer('of nobody', (tx) => tx.query('SELECT id FROM identity.firm')),
};
await database.end();
writeSync(1, JSON.stringify(said));
