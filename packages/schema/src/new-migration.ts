import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { draftMigration } from './generate.ts';
import { tables } from './tables.ts';

// `pnpm migration <words> [schema.table ...]`: a new file in `migrations/`, with the rights
// and policies of each named table already in it. An existing file is never written over.
const [words = '', ...names] = process.argv.slice(2);
const { name, text } = draftMigration(words, names, new Date(), tables);
writeFileSync(join(import.meta.dirname, '../migrations', name), text, { flag: 'wx' });
