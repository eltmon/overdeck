/**
 * PAN-7963: the Blood arm. One native process lives as long as the worker and
 * answers one request at a time: a JSON line in, a JSON line out. Node finds
 * the files with the shipped functions, so all arms read the same list.
 *
 * Every doubt fails the request: a wrong id or shape, an answer over the
 * limit, a deadline, an exit. The process is then killed and reaped, and the
 * next request starts a new one. TypeScript never answers in its place.
 */
import { spawn } from 'node:child_process';
import { basename } from 'node:path';

import { hasTranscriptReader } from '../../../src/lib/cloister/transcript-activity.ts';
import { claudeSessionDirForTranscript, listClaudeSessionSubagentTranscripts } from '../../../src/lib/runtimes/storage/claude-code.ts';
import { clock, DEADLINE_MS } from './metrics.mjs';

const RESPONSE_LIMIT = 64 * 1024 ** 2;
const STDERR_LIMIT = 8 * 1024;
const NEWLINE = 10;

const isTime = Number.isSafeInteger;
const isIntervals = (value) => Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && isTime(pair[0]) && isTime(pair[1]));
const isActivity = (value) => typeof value === 'object' && value !== null && Object.keys(value).length === 7
  && (value.firstAt === null || isTime(value.firstAt)) && (value.lastAt === null || isTime(value.lastAt))
  && isIntervals(value.model) && isIntervals(value.tool) && isIntervals(value.gateCommand) && typeof value.queuedGate === 'boolean'
  && Array.isArray(value.folders) && value.folders.length <= 20 && value.folders.every((folder) => typeof folder === 'string');

export class NativeReader {
  #child = null;
  #pending = null;
  #nextId = 1;

  constructor({ command, args = [], deadlineMs = DEADLINE_MS, responseLimit = RESPONSE_LIMIT }) {
    Object.assign(this, { command, args, deadlineMs, responseLimit });
  }

  get pid() { return this.#child?.process.pid ?? null; }

  start() {
    if (this.#child) return;
    const child = { process: spawn(this.command, this.args, { env: {}, stdio: 'pipe' }), stderr: Buffer.alloc(0), chunks: [], bytes: 0 };
    child.exited = new Promise((resolve) => { child.process.once('close', resolve); });
    this.#child = child;
    child.process.on('error', (error) => this.#fail(child, `could not start: ${error.code ?? error.message}`));
    child.process.once('exit', (code, signal) => this.#fail(child, `process exited (${signal ?? code})`));
    // A broken pipe is reported by the exit; without a listener it would end the worker.
    child.process.stdin.on('error', (error) => this.#fail(child, `pipe failed: ${error.code}`));
    child.process.stderr.on('data', (chunk) => { child.stderr = Buffer.concat([child.stderr, chunk]).subarray(0, STDERR_LIMIT); });
    child.process.stdout.on('data', (chunk) => this.#receive(child, chunk));
  }

  /** Ends the process and fails the request it was working on. Messages of an older process are ignored. */
  #fail(child, reason) {
    if (this.#child !== child) return;
    this.#child = null;
    child.process.kill('SIGKILL');
    const pending = this.#pending;
    this.#pending = null;
    if (!pending) return;
    clearTimeout(pending.timer);
    const said = child.stderr.toString('utf8').trim();
    void child.exited.then(() => pending.reject(new Error(said ? `${reason}: ${said}` : reason)));
  }

  #receive(child, chunk) {
    if (this.#child !== child) return;
    if (!this.#pending) return void this.#fail(child, 'answer without a request');
    child.bytes += chunk.length;
    if (child.bytes > this.responseLimit) return void this.#fail(child, 'answer over the limit');
    child.chunks.push(chunk);
    const end = chunk.indexOf(NEWLINE);
    if (end === -1) return;
    if (end !== chunk.length - 1) return void this.#fail(child, 'more than one answer');
    const line = child.chunks.length === 1 ? chunk : Buffer.concat(child.chunks);
    const { id, resolve, timer } = this.#pending;
    const receivedAt = clock();
    let answer;
    try { answer = JSON.parse(line.toString('utf8')); } catch { return void this.#fail(child, 'answer is not JSON'); }
    if (answer?.id !== id) return void this.#fail(child, `answer has the wrong id ${JSON.stringify(answer?.id)}`);
    if (typeof answer.error !== 'string' && answer.result !== null && !isActivity(answer.result)) return void this.#fail(child, 'answer has the wrong shape');
    clearTimeout(timer);
    this.#pending = null;
    child.chunks = [];
    child.bytes = 0;
    resolve({ ...answer, receivedAt, decodeMs: clock() - receivedAt, responseBytes: line.length });
  }

  /** `request` is everything but the id. A rejected request (`error`) leaves the process running. */
  async ask(request) {
    if (this.#pending) throw new Error('one request at a time');
    this.start();
    const child = this.#child;
    const id = this.#nextId++;
    const answer = await new Promise((resolve, reject) => {
      this.#pending = { id, resolve, reject, timer: setTimeout(() => this.#fail(child, 'deadline passed'), this.deadlineMs) };
      child.process.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    });
    if (answer.error !== undefined) throw new Error(`rejected: ${answer.error}`);
    return answer;
  }

  /** Closes the pipe, which ends the process; after two seconds it is killed. */
  async close() {
    const child = this.#child;
    if (!child) return;
    this.#child = null;
    child.process.stdin.end();
    const timer = setTimeout(() => child.process.kill('SIGKILL'), 2_000);
    await child.exited;
    clearTimeout(timer);
  }
}

export function createArm({ binary, ...options }) {
  const reader = new NativeReader({ command: binary, ...options });
  reader.start();
  return {
    reader,
    close: () => reader.close(),
    run: async (query, probe) => {
      if (!hasTranscriptReader(query.kind)) return null;
      const startedAt = probe ? clock() : 0;
      const folder = claudeSessionDirForTranscript(query.path, basename(query.path, '.jsonl'));
      const files = [query.path, ...(folder ? listClaudeSessionSubagentTranscripts(folder).transcripts : [])];
      const askedAt = probe ? clock() : 0;
      const { kind, branch, sinceMs, untilMs } = query;
      const answer = await reader.ask({ files, kind, branch, sinceMs, untilMs, ...(probe && { probe: true }) });
      if (probe) {
        const { totalNs, readNs, ...counts } = answer.stats;
        Object.assign(probe, {
          discoveryMs: askedAt - startedAt, nativeMs: totalNs / 1e6, nativeReadMs: readNs / 1e6,
          // The request, its answer and both wake-ups: all of the exchange but the native work.
          pipeMs: answer.receivedAt - askedAt - totalNs / 1e6, decodeMs: answer.decodeMs, responseBytes: answer.responseBytes, ...counts,
        });
      }
      return answer.result;
    },
  };
}

export const bloodArm = (binary) => ({ name: 'blood', module: import.meta.url, options: { binary } });
