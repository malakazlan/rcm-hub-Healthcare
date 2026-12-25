import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { throwawayRepo, type ThrowawayRepo } from '../check/test-support/throwaway-repo.ts';

const commit = (repo: ThrowawayRepo): ReturnType<ThrowawayRepo['git']> => {
  repo.mustGit('add', '--all');
  return repo.git('commit', '--message', 'Change');
};
const stamp = (repo: ThrowawayRepo): void => {
  writeFileSync(
    join(repo.dir, '.git/check-passed'),
    `${repo.mustGit('rev-parse', 'HEAD^{tree}')}\n`,
  );
};

test('hooks: commit on main is refused; on a branch it succeeds', async (t) => {
  const repo = throwawayRepo(t);
  repo.write('note.txt', 'a note\n');
  repo.mustGit('switch', '--quiet', 'main');
  const onMain = await commit(repo);
  assert.equal(onMain.code, 1, onMain.output);
  assert.match(onMain.output, /git switch -c/);

  repo.mustGit('switch', '--quiet', 'work/sample');
  const onBranch = await commit(repo);
  assert.equal(onBranch.code, 0, onBranch.output);
});

test('hooks: push without the stamp is refused; with it, it succeeds', async (t) => {
  const repo = throwawayRepo(t);
  repo.write('note.txt', 'a note\n');
  await commit(repo);
  const push = (): ReturnType<ThrowawayRepo['git']> => repo.git('push', 'origin', 'work/sample');

  const unchecked = await push();
  assert.equal(unchecked.code, 1, unchecked.output);
  assert.match(unchecked.output, /pnpm check/);

  stamp(repo);
  const checked = await push();
  assert.equal(checked.code, 0, checked.output);

  repo.write('note.txt', 'another note\n');
  await commit(repo);
  const changedSince = await push();
  assert.equal(changedSince.code, 1, changedSince.output);

  const deletion = await repo.git('push', 'origin', '--delete', 'work/sample');
  assert.equal(deletion.code, 0, deletion.output);
});

test('hooks: push to main is refused', async (t) => {
  const repo = throwawayRepo(t);
  repo.write('note.txt', 'a note\n');
  await commit(repo);
  stamp(repo);
  const { code, output } = await repo.git('push', 'origin', 'work/sample:main');
  assert.equal(code, 1, output);
  assert.match(output, /pull request/);
});

test('hooks: secret-shaped text in the staged content is refused', async (t) => {
  const repo = throwawayRepo(t);
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  repo.write('note.txt', `${secret}\n`);
  repo.mustGit('add', '--all');
  // What will be committed counts, not what is in the folder.
  repo.write('note.txt', 'a note\n');
  const { code, output } = await repo.git('commit', '--message', 'Change');
  assert.equal(code, 1, output);
  assert.match(output, /note\.txt:1/);
  assert.equal(output.includes(secret), false, 'the refusal repeats the secret');
});

const generated = {
  'apps/sample/routes.json': '["/a"]\n',
  'apps/sample/generate.ts':
    `import { writeFileSync } from 'node:fs';\n` +
    `writeFileSync('apps/sample/routes.json', '["/a","/b"]\\n');\n`,
  'tools/structure/generated.json': '{ "apps/sample/routes.json": "apps/sample/generate.ts" }\n',
};

test("hooks: staged generated file is refused; its generator's run is not", async (t) => {
  const repo = throwawayRepo(t, generated);
  repo.write('apps/sample/routes.json', '["/by-hand"]\n');
  const byHand = await commit(repo);
  assert.equal(byHand.code, 1, byHand.output);
  assert.match(byHand.output, /node apps\/sample\/generate\.ts/);
  assert.equal(
    readFileSync(join(repo.dir, 'apps/sample/routes.json'), 'utf8'),
    '["/by-hand"]\n',
    'the hook changed the working tree',
  );

  await repo.node('apps/sample/generate.ts');
  const byGenerator = await commit(repo);
  assert.equal(byGenerator.code, 0, byGenerator.output);

  repo.write('apps/sample/generate.ts', "throw new Error('broken');\n");
  repo.write('apps/sample/routes.json', '["/by-hand"]\n');
  const unproven = await commit(repo);
  assert.equal(unproven.code, 1, unproven.output);
  repo.mustGit('reset', '--quiet', '--hard');

  repo.write('apps/sample/client.generated.ts', 'export {};\n');
  const unlisted = await commit(repo);
  assert.equal(unlisted.code, 1, unlisted.output);
  assert.match(unlisted.output, /tools\/structure\/generated\.json/);
});

const migrations = {
  'packages/db/migrations/0001_first.sql': 'select 1;\n',
  'packages/db/migrations/exceptions.json': '[]\n',
  'packages/schema/migrations/20260101000000_first.sql': 'select 1;\n',
  // Not migrations: SQL elsewhere, a folder whose name only ends alike, a name without the ending.
  'packages/db/seeds/sample.sql': 'select 1;\n',
  'packages/db/old-migrations/0001_first.sql': 'select 1;\n',
  'packages/db/migrations/list-sql': 'select 1;\n',
};

test('hooks: changing a migration that is on main is refused; adding one succeeds', async (t) => {
  const repo = throwawayRepo(t, migrations);
  repo.write('packages/db/migrations/0001_first.sql', 'select 2;\n');
  const changed = await commit(repo);
  assert.equal(changed.code, 1, changed.output);
  assert.match(changed.output, /new migration/);

  repo.mustGit('reset', '--quiet', '--hard');
  repo.mustGit('rm', '--quiet', 'packages/db/migrations/0001_first.sql');
  const removed = await commit(repo);
  assert.equal(removed.code, 1, removed.output);

  // In whatever package, under whatever name.
  repo.mustGit('reset', '--quiet', '--hard');
  repo.write('packages/schema/migrations/20260101000000_first.sql', 'select 2;\n');
  const dated = await commit(repo);
  assert.equal(dated.code, 1, dated.output);
  assert.match(dated.output, /packages\/schema\/migrations\/20260101000000_first\.sql/);

  // The list of exceptions beside the migrations is no migration: it grows with them.
  // Neither is SQL in another folder, nor a file without the ending.
  repo.mustGit('reset', '--quiet', '--hard');
  repo.write('packages/db/migrations/exceptions.json', '[{}]\n');
  repo.write('packages/db/seeds/sample.sql', 'select 2;\n');
  repo.write('packages/db/old-migrations/0001_first.sql', 'select 2;\n');
  repo.write('packages/db/migrations/list-sql', 'select 2;\n');
  const listed = await commit(repo);
  assert.equal(listed.code, 0, listed.output);

  repo.write('packages/db/migrations/0002_second.sql', 'select 2;\n');
  const added = await commit(repo);
  assert.equal(added.code, 0, added.output);

  // A merge from main stages the migrations of others, unchanged.
  repo.mustGit('switch', '--quiet', 'main');
  repo.write('packages/db/migrations/0003_third.sql', 'select 3;\n');
  repo.mustGit('add', '--all');
  repo.mustGit('commit', '--quiet', '--no-verify', '--message', 'Third');
  repo.mustGit('push', '--quiet', '--no-verify', 'origin', 'main');
  repo.mustGit('switch', '--quiet', 'work/sample');
  repo.mustGit('merge', '--quiet', '--no-commit', 'main');
  const merged = await repo.git('commit', '--message', 'Merge main');
  assert.equal(merged.code, 0, merged.output);
});

test('guard-edit: a generated file and an applied migration exit 2; other files exit 0', async (t) => {
  const repo = throwawayRepo(t, { ...generated, ...migrations });
  const guard = (path: string): ReturnType<ThrowawayRepo['node']> =>
    repo.node('tools/hooks/guard-edit.ts', path);

  for (const path of [
    'apps/sample/routes.json',
    'apps/new/client.generated.ts',
    'packages/db/migrations/0001_first.sql',
  ]) {
    for (const given of [path, join(repo.dir, path)]) {
      const { code, output } = await guard(given);
      assert.equal(code, 2, `${given}: ${output}`);
      assert.equal(output.trim().split('\n').length, 1, output);
    }
  }
  for (const path of [
    'apps/sample/generate.ts',
    'packages/db/migrations/0002_second.sql',
    join(repo.dir, '../elsewhere.generated.ts'),
  ]) {
    const { code, output } = await guard(path);
    assert.equal(code, 0, `${path}: ${output}`);
  }
});

test('format-file: formats the file it is given; a kind it does not know is left alone', async (t) => {
  const repo = throwawayRepo(t);
  repo.write('a file.json', '{"a":\n1}\n');
  repo.write('note.unknown', '{"a":\n1}\n');
  for (const path of ['a file.json', join(repo.dir, 'note.unknown')]) {
    const { code, output } = await repo.node('tools/hooks/format-file.ts', path);
    assert.equal(code, 0, output);
  }
  assert.equal(readFileSync(join(repo.dir, 'a file.json'), 'utf8'), '{ "a": 1 }\n');
  assert.equal(readFileSync(join(repo.dir, 'note.unknown'), 'utf8'), '{"a":\n1}\n');
});
