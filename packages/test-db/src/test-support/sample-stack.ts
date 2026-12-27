import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { image } from '../image.ts';
import type { Project, StackSuite } from '../stack-project.ts';

/**
 * Brings up a small stack: a service that stays, a command that ran once and lies about, a
 * volume, and a network of its own beside the one that the suite made.
 */
export function sampleStack(suite: StackSuite): Project {
  const folder = suite.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nLABEL of=sample\n`);
  const file = join(folder, 'compose.yaml');
  writeFileSync(
    file,
    `services:
  stays:
    image: \${SAMPLE_IMAGE:?name it}
    command: [sleep, '300']
    networks: [inner, outer]
    volumes: ['data:/data']
  once:
    image: \${SAMPLE_IMAGE:?name it}
    profiles: [release]
    command: [echo, done]
volumes:
  data: {}
networks:
  inner: {}
  outer: { external: true, name: '\${SAMPLE_NETWORK:?name it}' }
`,
  );
  const project = suite.project(file, {
    SAMPLE_IMAGE: suite.buildImage('sample', folder),
    SAMPLE_NETWORK: suite.makeNetwork(),
  });
  for (const words of [
    ['up', '--detach'],
    ['run', '--detach', 'once'],
  ]) {
    const { status, stderr } = project.compose(...words);
    if (status !== 0) throw new Error(stderr);
  }
  return project;
}
