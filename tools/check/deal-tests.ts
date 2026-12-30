/** One part of the tests, counted from 1. */
export interface Shard {
  index: number;
  total: number;
}

export const shardName = ({ index, total }: Shard): string => `${String(index)}/${String(total)}`;

/**
 * The test files that take a minute or more, those that draw the largest pages and those that
 * fetch an image of their own, with the seconds each took alone, the slowest first. A file that
 * is not here is dealt all the same: the list only keeps the shards even.
 */
export const heavy: readonly (readonly [path: string, seconds: number])[] = [
  ['packages/test-db/src/stack.test.ts', 396],
  ['packages/test-db/src/deployed.test.ts', 299],
  ['packages/schema/src/deployed.test.ts', 206],
  ['packages/file-service/src/read.test.ts', 190],
  ['apps/keys/src/stack.test.ts', 185],
  ['apps/api/src/publish.test.ts', 177],
  ['packages/key-store/src/command.test.ts', 175],
  ['apps/api/src/image.test.ts', 147],
  ['packages/key-store/src/deployed.test.ts', 130],
  ['packages/test-product/src/isolation.test.ts', 118],
  ['packages/dispatcher/src/dispatcher.test.ts', 110],
  ['apps/taker/src/taker.test.ts', 95],
  ['packages/test-db/src/publishing.test.ts', 89],
  ['packages/file-service/src/check.test.ts', 85],
  ['packages/test-db/src/stack-project.test.ts', 84],
  ['apps/runner/src/both.test.ts', 68],
  ['apps/runner/src/runner.test.ts', 67],
  ['packages/test-product/src/rows.test.ts', 66],
  ['packages/data/src/audit.test.ts', 66],
  ['packages/scanner/src/container.test.ts', 38],
  ['packages/read-child-test/src/limits.test.ts', 35],
  ['apps/api/src/page-route.test.ts', 32],
  ['packages/page-child-test/src/limits.test.ts', 29],
  ['packages/read-child-test/src/read.test.ts', 21],
  ['packages/read-child-test/src/detect.test.ts', 20],
  ['packages/page-child-test/src/layer.test.ts', 18],
  ['packages/page-child-test/src/draw.test.ts', 11],
  ['packages/page-child-test/src/refusals.test.ts', 11],
  ['packages/read-child-test/src/refusals.test.ts', 10],
];

/** The seconds of the steps that shard 1 runs beside its tests. */
const otherSteps = 60;

/**
 * The files of one shard. A heavy file goes to the shard that has the least so far, the other
 * files in turn by their path, so that each file is of one shard on every machine.
 */
export function dealTests(
  { index, total }: Shard,
  files: string[],
  weights = heavy,
  handicap = otherSteps,
): string[] {
  const shards = Array.from({ length: total }, (_, at) => ({
    load: at === 0 ? handicap : 0,
    files: [] as string[],
  }));
  const present = weights.filter(([path]) => files.includes(path));
  for (const [path, seconds] of present) {
    const least = shards.reduce((one, other) => (other.load < one.load ? other : one));
    least.files.push(path);
    least.load += seconds;
  }
  const dealt = new Set(present.map(([path]) => path));
  const others = files.filter((path) => !dealt.has(path)).sort();
  return [
    ...(shards[index - 1]?.files ?? []),
    ...others.filter((_, at) => at % total === index - 1),
  ];
}
