import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderBootstrap } from './bootstrap.ts';
import { logins, owners } from './roles.ts';

// Listed in tools/structure/generated.json: the commit hook runs this and compares.
writeFileSync(join(import.meta.dirname, '../bootstrap.sql'), renderBootstrap(owners, logins));
