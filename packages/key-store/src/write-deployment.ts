import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderDeployment } from '@rcm/schema';
import { deployedDatabases } from './deployed-databases.ts';

// Listed in tools/structure/generated.json: the commit hook runs this and compares.
const folder = join(import.meta.dirname, '../../../deploy/database');
for (const [name, text] of Object.entries(renderDeployment(deployedDatabases))) {
  writeFileSync(join(folder, name), text);
}
