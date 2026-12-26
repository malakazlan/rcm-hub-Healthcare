export interface Output {
  /** Writes one line of the log, or nothing once the output was lost. */
  write: (line: string) => void;
  /** Settles when what was written has left the process, or never will. */
  flushed: () => Promise<void>;
}

/**
 * The output of a process that must not run without its log. When one of its two streams
 * cannot be written, as when its reader is gone, nothing more is written on either, because
 * each further line would fail in the same way, and `onLost` is called, once.
 */
export function processOutput(onLost: () => void): Output {
  let isLost = false;
  const lost = (): void => {
    if (isLost) return;
    isLost = true;
    onLost();
  };
  for (const stream of [process.stdout, process.stderr]) stream.on('error', lost);
  return {
    write: (line) => {
      if (!isLost) process.stdout.write(line);
    },
    flushed: () =>
      new Promise((resolve) => {
        process.stdout.write('', () => {
          resolve();
        });
      }),
  };
}
