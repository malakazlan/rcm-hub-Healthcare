import assert from 'node:assert/strict';
import { test } from 'node:test';
import { driverOutside, importsDriver, isDriverScanned } from './driver.ts';
import { gitFiles, readText } from './repo-files.ts';

test('structure: the database driver is imported in the data layer only [ADR-041]', () => {
  const sources = gitFiles('--cached', '--others', '--exclude-standard').filter(isDriverScanned);
  for (const path of ['packages/data/src/database.ts', 'apps/api/src/main.ts']) {
    assert.ok(sources.includes(path), `${path} is not read`);
  }
  assert.deepEqual(driverOutside(sources, readText), []);

  const importing = [
    `import { Pool } from 'pg';`,
    `import pg from "pg";`,
    `import type { PoolClient } from 'pg';`,
    `export { Client } from 'pg';`,
    `const { Client } = await import('pg');`,
    `const pg = require("pg");`,
    `import Cursor from 'pg-cursor';`,
    `import { Pool } from 'pg-pool';`,
    `import Client from 'pg/lib/client.js';`,
    `import { Parser } from 'pg-protocol/dist/parser.js';`,
    `import 'pg';`,
    'await import(`pg`);',
    `import {Pool} from'pg';`,
    `import { Pool } from /* the driver */ 'pg';`,
    `const pg = require( 'pg' );`,
  ];
  for (const line of importing) assert.ok(importsDriver(line), line);
  for (const line of [
    `import { openDatabase } from '@rcm/data';`,
    `import { png } from 'pgn';`,
    `import { png } from 'pgn/lib/index.js';`,
    `import 'page';`,
    `const imported = 'pg';`,
    `const from = 'pg';`,
    `// the driver is called pg`,
  ]) {
    assert.ok(!importsDriver(line), line);
  }

  assert.deepEqual(
    driverOutside(
      [
        'apps/api/src/main.ts',
        'packages/billing/src/pay.ts',
        'packages/data/src/database.ts',
        'packages/schema/src/migrate.ts',
        // The keys are in a database without a scope, which @rcm/data cannot open.
        'packages/key-store/src/database.ts',
        'packages/key-store/tools/copy.ts',
        'packages/database/src/pool.ts',
      ],
      () => importing[0] ?? '',
    ),
    [
      'apps/api/src/main.ts: imports the database driver: reach the database through @rcm/data',
      'packages/billing/src/pay.ts: imports the database driver: reach the database through @rcm/data',
      'packages/key-store/tools/copy.ts: imports the database driver: reach the database through @rcm/data',
      // A folder whose name only begins alike is another package.
      'packages/database/src/pool.ts: imports the database driver: reach the database through @rcm/data',
    ],
  );
  assert.deepEqual(
    [
      'apps/api/src/main.ts',
      'workers/reader/src/main.mts',
      'tools/check/main.ts',
      'packages/data/src/database.test.ts',
      'packages/schema/src/test-support/client.ts',
      'packages/data/README.md',
    ].filter(isDriverScanned),
    ['apps/api/src/main.ts', 'workers/reader/src/main.mts', 'tools/check/main.ts'],
  );
});
