import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { pinnedPackages } from '../deploy/context.ts';
import { faultsOf } from './dockerfile.ts';
import { gitFiles, readText, root } from './repo-files.ts';

const files = gitFiles('--cached', '--others', '--exclude-standard', '--', 'deploy');
const dockerfiles = files.filter((path) => /[^/]*dockerfile[^/]*$/i.test(path));
const scripts = files.filter((path) => readText(path).startsWith('#!/bin/sh'));
/** What reaches the network from a script that runs in a container. */
const fetches = /\b(curl|wget|apt|apt-get|apk|git|npm|pnpm|pip)\b|https?:/;

test('deployed: a Dockerfile takes its parts by their pins and reaches no network [ADR-001]', () => {
  assert.deepEqual(dockerfiles, ['deploy/application/Dockerfile', 'deploy/database/Dockerfile']);
  for (const path of scripts) {
    assert.doesNotMatch(readText(path).replaceAll(/^#.*$/gm, ''), fetches, path);
  }

  const text = readText('deploy/database/Dockerfile');
  const { postgres } = JSON.parse(readText('deploy/database/pins.json')) as {
    postgres: { image: string };
  };
  assert.match(postgres.image, /^postgres@sha256:[0-9a-f]{64}$/);
  const packages = pinnedPackages('database');
  const pins = { image: postgres.image, packages: packages.map(({ file }) => file) };
  assert.deepEqual(faultsOf(text, pins), []);

  // Everything that is not on the list is refused, each here for one reason.
  const from = `FROM ${postgres.image}\n`;
  for (const [line, reason] of [
    ['COPY --from=busybox /bin/busybox /bin/', /^COPY takes no --from=busybox$/],
    ['COPY --from=0 /x /y', /^COPY takes no --from=0$/],
    ['COPY ../x /x', /^COPY takes no \.\.\/x$/],
    ['COPY /x /x', /^COPY takes no \/x$/],
    ['COPY a/../../x /x', /^COPY takes no a\//],
    ['COPY <<EOF /x\nx\nEOF', /^COPY takes no <<EOF$/],
    ['COPY ["x", "/x"]', /^COPY takes no \["x",$/],
    ['ADD x /x', /^no instruction of ours: ADD x \/x$/],
    ['ADD https://example.test/x /x', /^no instruction of ours: ADD/],
    ['ONBUILD RUN set -eu', /^no instruction of ours: ONBUILD/],
    ['SHELL ["/bin/bash", "-c"]', /^no instruction of ours: SHELL/],
    ['from busybox', /^no instruction of ours: from busybox$/],
    ['  FROM busybox', /^no instruction of ours: {3}FROM busybox$/],
    ['copy x /x', /^no instruction of ours: copy/],
    ['FROM busybox', /^FROM is there once/],
    [`FROM ${postgres.image}`, /^FROM is there once/],
    ['RUN --mount=type=bind,from=busybox,target=/x set -eu', /^RUN takes no --mount/],
    ['RUN --network=host set -eu', /^RUN takes no --network/],
    ['RUN ["curl", "x"]', /^RUN takes no \["curl"/],
    ['RUN curl -O x', /^RUN takes no curl -O x$/],
    ['RUN set -eu; wget x', /^RUN takes no wget x$/],
    ['RUN set -eu && apt-get update', /^RUN takes no apt-get update$/],
    ['RUN echo x | sh', /^RUN takes no sh$/],
    ['RUN cu\\\nrl x', /^RUN takes no curl x$/],
    ['RUN cu\\\n# a comment\n\nrl x', /^RUN takes no curl x$/],
    ['RUN cu""rl x', /^RUN takes no cu""rl x$/],
    ["RUN cu''rl x", /^RUN takes no cu''rl x$/],
    ['RUN echo x > /dev/tcp/example.test/80', /^RUN takes no echo x > /],
    ['RUN echo $(curl x)', /^RUN takes no echo \$\(curl x\)$/],
    ['RUN echo `curl x`', /^RUN takes no echo `curl x`$/],
    ['RUN echo "x"', /^RUN takes no echo "x"$/],
    ['RUN echo x & curl x', /^RUN takes no echo x & curl x$/],
    ['RUN <<EOF\ncurl x\nEOF', /^RUN takes no <<EOF$/],
    ['RUN perl x', /^RUN takes no perl x$/],
    ['RUN python3 x', /^RUN takes no python3 x$/],
    ['RUN openssl s_client x', /^RUN takes no openssl s_client x$/],
    ['RUN x=y curl x', /^RUN takes no x=y curl x$/],
    ['RUN install --strip-program=/x -s a b', /^RUN takes no install --strip/],
    ['RUN echo x; dpkg --install libevent.deb', /^RUN begins with set -eu$/],
    ['RUN set -eu || echo x', /^RUN takes no $/],
    ['USER\tpostgres', /^a sign that hides: "\\t"$/],
    ['RUN dpkg -i other.deb', /^RUN takes no dpkg -i other\.deb$/],
    ['RUN dpkg --install other.deb', /^RUN takes no dpkg --install other\.deb$/],
    ['RUN dpkg --install libevent.deb other.deb', /^RUN takes no dpkg --install/],
  ] as const) {
    const found = faultsOf(`${from}${line}\n`, pins);
    assert.match(found[0] ?? 'nothing', reason, line);
  }
  for (const start of [
    'FROM postgres:18.7\n',
    'FROM postgres\n',
    `FROM ${postgres.image} AS one\n`,
    `FROM --platform=x ${postgres.image}\n`,
    `FROM postgres@sha256:${'0'.repeat(64)}\n`,
    `ARG x=1\n${from}`,
    '',
  ]) {
    assert.match(faultsOf(`${start}USER postgres\n`, pins)[0] ?? 'nothing', /^FROM is/, start);
  }
  // A first line that names another reader of the file, or another sign of a continuation.
  for (const line of ['# syntax=docker/dockerfile:1', '#escape=`', '# Check = skip=all']) {
    assert.match(faultsOf(`${line}\n${from}`, pins)[0] ?? 'nothing', /^a directive: /, line);
  }

  // Every package that is pinned is checked, by its pin, and nothing else is installed.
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

test('deployed: the application stands on the pinned Node and on nothing else [ADR-001]', () => {
  const text = readText('deploy/application/Dockerfile');
  const { node } = JSON.parse(readText('deploy/application/pins.json')) as {
    node: { image: string };
  };
  assert.match(node.image, /^node@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(pinnedPackages('application'), []);
  assert.deepEqual(faultsOf(text, { image: node.image, packages: [] }), []);
  // The image that is run is the one this file ends as: its last user is not root.
  assert.deepEqual(text.match(/^USER .*$/gm), ['USER node']);
});

test('deployed: the numbers of the users are written once [ADR-003]', () => {
  const text = readText('deploy/database/Dockerfile');
  const { users, groups } = JSON.parse(readText('deploy/database/pins.json')) as {
    users: Record<string, number>;
    groups: Record<string, number>;
  };
  // That of `postgres` is the base's own.
  const { postgres, ...added } = users;
  assert.equal(postgres, 999);
  const numbersOf = (program: string, option: string): Record<string, number> =>
    Object.fromEntries(
      [...text.matchAll(new RegExp(`${program} --${option} (\\d+) .*?(\\w+);`, 'g'))].map(
        ([, number, name]) => [name ?? '', Number(number)],
      ),
    );
  assert.deepEqual(numbersOf('useradd', 'uid'), added);
  assert.deepEqual(numbersOf('groupadd', 'gid'), groups);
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
