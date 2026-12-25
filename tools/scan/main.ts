import { text } from 'node:stream/consumers';
import { scanTelemetry } from './telemetry.ts';

// Reads what a program wrote from standard input; the arguments are the values to look for.
const written = await text(process.stdin);
if (written.trim() === '') {
  console.error('nothing to scan: pass the output of a program on standard input');
  process.exitCode = 2;
}
const findings = scanTelemetry(written, process.argv.slice(2));
for (const { line, kind } of findings) console.log(`line ${String(line)} holds a ${kind}`);
if (findings.length > 0) process.exitCode = 1;
