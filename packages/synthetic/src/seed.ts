import type { Logger } from '@rcm/logger';

/** Writes one kind of invented data into the development database. */
export type Seeder = () => Promise<void>;

/** In the order in which they run. A slice that brings a table adds its seeder here. */
export const seeders: Seeder[] = [];

export async function seed(log: Logger): Promise<void> {
  for (const run of seeders) await run();
  log.info('seed.done', { count: seeders.length });
}
