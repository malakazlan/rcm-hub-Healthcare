import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSecretsInHistory } from './history.ts';
import { throwawayRepo, type ThrowawayRepo } from './test-support/throwaway-repo.ts';

// Built at run time, so that this file holds nothing that looks like a secret.
const secret = ['gh', 'p_', 'a1B2'.repeat(9)].join('');

/** Commits past the hook, as someone without the hooks would, and returns the short name. */
function commit(repo: ThrowawayRepo, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) repo.write(path, text);
  repo.mustGit('add', '--all');
  repo.mustGit('commit', '--quiet', '--no-verify', '--message', 'Change');
  return repo.mustGit('rev-parse', '--short', 'HEAD');
}

test('secrets: a secret added in one commit and removed in the next is still found [NFR-SEC-03]', async (t) => {
  const repo = throwawayRepo(t);
  const added = commit(repo, { 'a note.txt': `first\n${secret}\n` });
  commit(repo, { 'a note.txt': 'first\n' });

  for (const options of [[], ['--all']]) {
    const { code, output } = await repo.node('tools/check/main.ts', ...options);
    assert.equal(code, 1, output);
    assert.match(output, /^FAIL secrets/m);
    assert.ok(output.includes(`commit ${added}: a note.txt:2 looks like a secret (GitHub token)`));
    assert.match(output, /^fix: .*replace the secret at its issuer.*remove the commit/m);
    assert.equal(output.includes(secret), false, 'the finding repeats the secret');
  }
});

test('secrets: the history is that of the branch; without origin/main it is all of it', (t) => {
  const repo = throwawayRepo(t, { 'old.txt': `${secret}\n` });
  const base = repo.mustGit('rev-parse', '--short', 'HEAD');
  commit(repo, { 'old.txt': 'clean\n' });
  assert.deepEqual(findSecretsInHistory(repo.dir), []);

  repo.mustGit('update-ref', '-d', 'refs/remotes/origin/main');
  assert.deepEqual(findSecretsInHistory(repo.dir), [
    { commit: base, file: 'old.txt', line: 1, shape: 'GitHub token' },
  ]);
});

test('secrets: neither git settings, attributes nor a merge hide a secret in the history', (t) => {
  const repo = throwawayRepo(t, { 'shared.txt': 'one\n' });
  repo.mustGit('config', 'diff.noprefix', 'true');
  repo.mustGit('config', 'color.ui', 'always');
  repo.mustGit('config', 'log.showSignature', 'true');

  // The added line starts with "++ ", so that in the diff it looks like the name of a file.
  const hidden = commit(repo, {
    '.gitattributes': '*.dat -diff\n',
    'é note.dat': `x\n++ b/other.txt\n${secret}\n`,
  });
  repo.mustGit('switch', '--quiet', '--create', 'work/other');
  commit(repo, { 'shared.txt': 'two\n' });
  repo.mustGit('switch', '--quiet', 'work/sample');
  commit(repo, { 'shared.txt': 'three\n' });
  repo.mustGit('merge', '--quiet', '--no-commit', '--strategy=ours', 'work/other');
  const merged = commit(repo, { 'shared.txt': `four\n${secret}\n` });
  commit(repo, { 'shared.txt': 'five\n' });

  const found = findSecretsInHistory(repo.dir);
  assert.deepEqual(
    found.map(({ commit, line }) => [commit, line]),
    [
      [merged, 2],
      [hidden, 3],
    ],
  );
  assert.equal(found[0]?.file, 'shared.txt');
  assert.match(found[1]?.file ?? '', /é note\.dat$/);
});
