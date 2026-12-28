import { spawn } from 'node:child_process';
import { workerData } from 'node:worker_threads';
import { places, type Asked, type Reply, type WorkerInput } from './session-protocol.ts';

/**
 * What the held program does. A call is a line with its marker, the length of its text and the
 * options of psql, then the text, and then a line with the marker again, which runs it. The
 * text is kept in a file until then, and reaches psql through a pipe, as with a program of its
 * own. What psql prints passes through; after it comes the marker, on each of the two ways out.
 * A background job that a text starts with `\!` can print into the answer of a later call.
 *
 * The `psql` of the image is a script that looks for a server and then starts the newest psql
 * with this one setting. No server is to be looked for here, and the script takes four times as
 * long as all the rest.
 */
const loop = `
psql=/usr/lib/postgresql/$PG_MAJOR/bin/psql
if [ -x "$psql" ]; then export PGSYSCONFDIR=/etc/postgresql-common; else psql=psql; fi
text=$(mktemp) || exit 1
while IFS=' ' read -r marker length options; do
  head -c "$length" >"$text" || exit 1
  echo "$marker ready"
  read -r run && [ "$run" = "$marker" ] || exit 1
  eval "cat \\"\\$text\\" | \\"\\$psql\\" $options"
  status=$?
  echo "$marker" >&2
  echo "$marker $status"
done
rm -f "$text"`;

/** A word that the shell takes as it is. */
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const { cli, container, port, shared } = workerData as WorkerInput;
const child = spawn(cli, [
  ...['exec', '--interactive', '--user=root', container],
  ...['sh', '-c', loop],
]);
const tell = (reply?: Reply): void => {
  if (reply) port.postMessage(reply);
  Atomics.add(shared, places.turn, 1);
  Atomics.notify(shared, places.turn);
};
const isOver = (): void => {
  Atomics.store(shared, places.isOver, 1);
  tell();
  port.close();
};
Atomics.store(shared, places.pid, child.pid ?? 0);
child.on('exit', () => {
  Atomics.store(shared, places.pid, 0);
});
child.on('close', isOver);
// It could not be started. Only that is waited for: a program that ran is over at its close.
child.on('error', () => {
  if (child.pid === undefined) isOver();
});
// The program is gone, and its close says so.
child.stdin.on('error', () => undefined);

/** What one way out has printed since the last marker, and whether a marker ends it now. */
function reader(stream: NodeJS.ReadableStream) {
  let pieces: Buffer[] = [];
  let last = '';
  stream.on('data', (piece: Buffer) => {
    pieces.push(piece);
    // As long as the longest line of a marker, wherever the pieces were cut.
    last = (last + piece.subarray(-100).toString('latin1')).slice(-100);
    answerIfWhole();
  });
  return {
    /** What follows the marker in the last line, when it is the marker's own and is whole. */
    end: (marker: string): string | undefined => {
      const line = last.endsWith('\n') ? last.slice(0, -1) : '';
      const at = line.lastIndexOf(marker);
      return at === -1 ? undefined : line.slice(at + marker.length);
    },
    /** All that came before the last `length` bytes, which are the marker's line. */
    take: (length: number): string => {
      const all = Buffer.concat(pieces);
      pieces = [];
      last = '';
      return all.subarray(0, all.length - length).toString('utf8');
    },
  };
}

let marker: string | undefined;
const stdout = reader(child.stdout);
const stderr = reader(child.stderr);

function answerIfWhole(): void {
  if (marker === undefined) return;
  const end = stdout.end(marker);
  if (end === undefined) return;
  const lengthOf = (rest: string): number => `${marker ?? ''}${rest}\n`.length;
  if (end === ' ready') {
    stdout.take(lengthOf(end));
    tell('ready');
  } else if (stderr.end(marker) === '' && /^ \d+$/.test(end)) {
    tell({
      status: Number(end),
      stdout: stdout.take(lengthOf(end)),
      stderr: stderr.take(lengthOf('')),
    });
    marker = undefined;
  }
}

port.on('message', (asked: Asked) => {
  if (asked === 'end') child.kill('SIGKILL');
  else if ('run' in asked) child.stdin.write(`${asked.run}\n`);
  else {
    marker = asked.marker;
    const text = Buffer.from(asked.text, 'utf8');
    child.stdin.write(`${marker} ${String(text.length)} ${asked.options.map(quoted).join(' ')}\n`);
    child.stdin.write(text);
  }
});
