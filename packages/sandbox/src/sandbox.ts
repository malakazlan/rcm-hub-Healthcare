export interface Limits {
  /** The time of a run, by the clock. */
  seconds: number;
  /**
   * The address space of each process. The engine of a Node child sets aside far more of it
   * than it uses, so that this ends a child that takes without end; it is no measure of its use.
   */
  memoryBytes: number;
  /** The longest file that the child may write. */
  outputBytes: number;
  /** The longest answer that is read. */
  answerBytes: number;
  /** The processes and threads of the user that starts the child, the ones outside included. */
  processes: number;
}

export interface Child {
  /** The program and its words. After them come the input and the output directory. As the
   * program, `node` is the Node that runs this. */
  program: string[];
  /** The files and directories the program is made of: all that it finds beside its own. */
  code: string[];
}

export interface Run {
  /** The received file, and what the child is told about it. */
  input: { path: string; request: unknown };
  limits: Limits;
}

export type FailedRun =
  | 'timed_out'
  | 'memory'
  | 'crashed'
  | 'no_answer'
  | 'answer_malformed'
  | 'answer_too_large'
  | 'refused_to_start';

export type Outcome<T> =
  | { ok: true; answer: T; elapsedMs: number }
  | {
      ok: false;
      reason: FailedRun;
      exitCode?: number;
      signal?: string;
      /** How much the child wrote to its error stream, up to 4 KiB. What it wrote is dropped. */
      errorBytes?: number;
      elapsedMs: number;
    };

export interface Sandbox {
  /**
   * Runs a new child over one file. `read` gets the output directory after the child has ended
   * well and its answer is a file within its bound; what it returns is the answer, and when it
   * throws the answer is malformed. What the child wrote is not to be trusted, and it is gone
   * when the run returns.
   */
  run<T>(child: Child, run: Run, read: (outputDir: string) => Promise<T>): Promise<Outcome<T>>;
}
