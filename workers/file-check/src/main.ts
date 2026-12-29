import { check, RequestError } from './check.ts';

// Two paths and nothing else: no environment, no standard input. What went wrong is told by
// the exit code alone, because the text of an error could hold a part of the file.
const [inputDir, outputDir] = process.argv.slice(2);
try {
  if (inputDir === undefined || outputDir === undefined) throw new RequestError();
  await check(inputDir, outputDir);
} catch (error) {
  process.exitCode = error instanceof RequestError ? 2 : 1;
}
