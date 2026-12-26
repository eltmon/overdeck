/**
 * The small process that starts programs for the dashboard server (PAN-7253).
 *
 * Node starts a child with `fork`, and the kernel then copies the page tables of the whole process while the
 * main thread waits: about 30 ms in the server, about 1 ms here. Everything about a request (limit, count by
 * caller, git environment) stays in the server; this only runs `execFile` and sends back what it gave.
 *
 * A plain script on purpose: it imports nothing but Node, is copied beside the server bundle, and stays small.
 * It logs nothing, because a request holds an environment.
 *
 * Both pipes carry frames: three little-endian 32-bit lengths (header, stdout, stderr), a JSON header, then
 * the two outputs as bytes. A request has no output parts.
 */
import { execFile } from 'node:child_process';

process.title = 'overdeck-spawn-helper';

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();

/**
 * The outputs passed on since the last collection. They are memory outside the JavaScript heap, which a fork
 * copies, and an idle process never collects them. A collection here takes a few ms and holds up nobody.
 */
let passedOn = 0;
const COLLECT_AFTER_BYTES = 4 * 1024 * 1024;

/** @param {object} header @param {Buffer} stdout @param {Buffer} stderr */
function send(header, stdout, stderr) {
  const json = Buffer.from(JSON.stringify(header));
  const lengths = Buffer.allocUnsafe(12);
  lengths.writeUInt32LE(json.length, 0);
  lengths.writeUInt32LE(stdout.length, 4);
  lengths.writeUInt32LE(stderr.length, 8);
  process.stdout.cork();
  for (const part of [lengths, json, stdout, stderr]) if (part.length > 0) process.stdout.write(part);
  process.stdout.uncork();
  passedOn += stdout.length + stderr.length;
  if (passedOn < COLLECT_AFTER_BYTES) return;
  passedOn = 0;
  // After the answer went out. The server starts this script with --expose-gc.
  setTimeout(() => globalThis.gc?.(), 100);
}

/** @param {{ id: number, file: string, args: string[], input?: string, killAfterMs?: number, options: import('node:child_process').ExecFileOptions }} request */
function run({ id, file, args, input, killAfterMs, options }) {
  let overdue;
  const child = execFile(file, args, { ...options, encoding: 'buffer' }, (error, stdout, stderr) => {
    clearTimeout(overdue);
    children.delete(child);
    // `failure` names what Node itself said: a program that did not start, or too much output.
    const failure = error && typeof error.code === 'string' ? { message: error.message, name: error.name, errno: error.errno, syscall: error.syscall, path: error.path } : undefined;
    send({ id, ...(error ? { failed: true, code: error.code, killed: error.killed, signal: error.signal, failure } : {}) }, stdout, stderr);
  });
  children.add(child);
  // A program may end before it read everything; its exit says whether that is an error.
  if (input !== undefined) child.stdin?.on('error', () => {}).end(input);
  // A program that ignores the signal of its timeout.
  if (killAfterMs !== undefined) overdue = setTimeout(() => child.kill('SIGKILL'), killAfterMs);
}

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
  while (pending.length >= 12) {
    const length = pending.readUInt32LE(0);
    if (pending.length < 12 + length) break;
    const request = JSON.parse(pending.toString('utf8', 12, 12 + length));
    pending = pending.subarray(12 + length);
    try {
      run(request);
    } catch (error) {
      // `execFile` throws for arguments it does not take; the server asks again itself and gets the same error.
      send({ id: request.id, refused: String(error) }, Buffer.alloc(0), Buffer.alloc(0));
    }
  }
});

/** The server is gone, or stopped this helper: nobody reads the answers any more. */
function end() {
  for (const child of children) child.kill();
  process.exit(0);
}
process.stdin.on('end', end).on('error', end);
process.stdout.on('error', end);
// Ctrl-C reaches the whole terminal group; the server decides when to stop.
process.on('SIGINT', () => {});
