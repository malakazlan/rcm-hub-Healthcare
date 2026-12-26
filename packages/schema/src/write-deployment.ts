import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderDeployment } from './deployment.ts';
import { logins } from './roles.ts';

// Listed in tools/structure/generated.json: the commit hook runs this and compares.
const folder = join(import.meta.dirname, '../../../deploy/database');
for (const [name, text] of Object.entries(renderDeployment(logins))) {
  writeFileSync(join(folder, name), text);
}
