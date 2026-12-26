import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { pinnedPackages } from '../deploy/context.ts';
import { gitFiles, readText, root } from './repo-files.ts';

const files = gitFiles('--cached', '--others', '--exclude-standard', '--', 'deploy');
const dockerfiles = files.filter((path) => path.endsWith('/Dockerfile'));
const scripts = files.filter((path) => readText(path).startsWith('#!/bin/sh'));
/** Anything that reaches the network, or asks for a part by a name that can move. */
const fetches =
  /\b(curl|wget|apt|apt-get|apk|git|npm|pnpm install|pip)\b|^\s*(ADD|ONBUILD)\b|^#\s*syntax|https?:|--from=(?![a-z]+\b)/im;
const withoutComments = (text: string): string => text.replaceAll(/^#(?! *syntax).*$/gm, '');

test('deployed: a Dockerfile takes its parts by their pins and reaches no network [ADR-001]', () => {
  assert.deepEqual(dockerfiles, ['deploy/database/Dockerfile']);
  for (const path of [...dockerfiles, ...scripts]) {
    assert.doesNotMatch(withoutComments(readText(path)), fetches, path);
  }
  // What the rule is for: each of these is found.
  for (const line of [
    'RUN curl -O x',
    'RUN set -eu; wget x',
    'RUN apt-get update',
    'RUN apt install x',
    'ADD http://example.test/x /x',
    'ADD x /x',
    '# syntax=docker/dockerfile:1',
  ]) {
    assert.match(withoutComments(line), fetches, line);
  }

  const text = readText('deploy/database/Dockerfile');
  const { postgres } = JSON.parse(readText('deploy/database/pins.json')) as {
    postgres: { image: string };
  };
  assert.match(postgres.image, /^postgres@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(text.match(/^FROM .*$/gm), [`FROM ${postgres.image}`]);
  // Every package that is pinned is checked, by its pin, and nothing else is installed.
  const packages = pinnedPackages('database');
  assert.equal(packages.length, 3);
  assert.deepEqual(
    text.match(/echo '.*' \| \w+ --check --strict;/g),
    packages.map(
      ({ file, checksum: { algorithm, value } }) =>
        `echo '${value}  ${file}' | ${algorithm}sum --check --strict;`,
    ),
  );
  assert.deepEqual(text.match(/dpkg .*?;/g), [
    `dpkg --install ${packages.map(({ file }) => file).join(' ')};`,
  ]);
  assert.match(text, /^USER postgres$/m);
});

test('deployed: every script of an image is a plain shell script that stops at a failure', () => {
  assert.deepEqual(scripts, [
    'deploy/database/rcm-certificates',
    'deploy/database/rcm-database',
    'deploy/database/rcm-health',
    'deploy/database/rcm-pooler',
  ]);
  for (const path of scripts) {
    const { status, stderr } = spawnSync('sh', ['-n', join(root, path)], { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    assert.match(readText(path), /^set -eu$/m, path);
    assert.doesNotMatch(readText(path), /^\s*set -\w*x/m, `${path} would print what it holds`);
    assert.doesNotMatch(readText(path), /PASSWORD/i, path);
  }
});
