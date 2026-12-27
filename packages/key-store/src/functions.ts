import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { functionId, type DeclaredFunction } from '@rcm/schema';

export const bodiesFile = resolve(import.meta.dirname, '../function-bodies.json');

const bodies = JSON.parse(readFileSync(bodiesFile, 'utf8')) as Record<string, string>;

/**
 * Every function of the database of the keys: those that its triggers call, and nobody else
 * may. None runs with its owner's rights. Each is held to its definition in
 * `function-bodies.json`, which `target.test.ts --write` writes from a new database.
 */
export const keyFunctions: DeclaredFunction[] = [
  'key_begins',
  'key_of_one_firm',
  'key_stays',
  'key_changes',
  'object_key_changes',
].map((name) => {
  const id = { name: `keys.${name}`, arguments: [] };
  return {
    ...id,
    owner: 'rcm_owner_keys',
    definer: false,
    execute: [],
    body: bodies[functionId(id)] ?? '',
  };
});
