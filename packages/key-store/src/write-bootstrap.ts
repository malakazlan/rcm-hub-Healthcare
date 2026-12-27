import { writeFileSync } from 'node:fs';
import { renderBootstrap } from '@rcm/schema';
import { keyTarget } from './target.ts';

const { bootstrapFile, owners, logins, sources } = keyTarget;

// Listed in tools/structure/generated.json: the commit hook runs this and compares.
writeFileSync(bootstrapFile, renderBootstrap(owners, logins, sources));
