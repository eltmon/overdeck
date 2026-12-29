/** Parent side of the search pilot (PAN-7964): fixtures, workers and paired cells. */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import { assertInside, buildTranscript, createRandom, HELD_OUT_SEED, KIB, MIB, PRIMARY_SEED, sentinelFor, sha256, writeFixture } from './corpus.mjs';
import { nowNs, startRssSampler } from './metrics.mjs';

export const REQUEST_TIMEOUT_MS = 60_000;
const WORKER = join(import.meta.dirname, 'worker.mjs');

/** Full sizes from the measurement protocol. Checks pass smaller ones; only full runs may be published. */
export const FULL_PLAN = Object.freeze({
  mixedBytes: 256 * KIB, primaryBytes: 8 * MIB, appendBytes: 256 * KIB,
  warmups: 5, warmPairs: 50, coldPairs: 10, stageRepeats: 50,
  liveSessions: 900, missingSessions: 90, movedSessions: 10,
});

/** Only these variables reach a worker: no inherited credential, home or Node option. */
export function workerEnv(scratch) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: join(scratch, 'home'),
    OVERDECK_HOME: join(scratch, 'home', '.overdeck'),
    TMPDIR: join(scratch, 'tmp'),
    LANG: 'C.UTF-8',
    TZ: 'UTC',
  };
}

export class RequestTimeout extends Error {}

/** A client for one worker process. One request runs at a time. */
export class WorkerClient {
  #pending;
  #nextId = 1;
  #failure;
  #stderr = '';

  constructor(child) {
    this.child = child;
    this.exited = new Promise((resolve) => child.once('close', resolve));
    this.ready = new Promise((resolve, reject) => {
      this.#pending = { resolve: () => resolve(), reject };
    });
    this.ready.catch(() => {});
    child.stderr.setEncoding('utf8').on('data', (text) => { this.#stderr = (this.#stderr + text).slice(-2000); });
    child.stdin.on('error', () => { /* reported by the close handler */ });
    child.once('error', (error) => this.#fail(error));
    child.once('close', (code, signal) => this.#fail(new Error(`worker exited (${signal ?? code}): ${this.#stderr.trim().split('\n').at(-1)}`)));
    createInterface({ input: child.stdout }).on('line', (line) => this.#receive(line));
  }

  #fail(error) {
    this.#failure ??= error;
    this.#pending?.reject(this.#failure);
    this.#pending = undefined;
  }

  #receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#fail(new Error('worker sent a malformed reply'));
      this.child.kill('SIGKILL');
      return;
    }
    const pending = this.#pending;
    this.#pending = undefined;
    pending?.resolve({ ...message, outputBytes: Buffer.byteLength(line) + 1, decodedNs: nowNs() });
  }

  /** Send one request. On the deadline the worker is killed, so a late reply can never be counted. */
  async request(op, input = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.#failure) throw this.#failure;
    if (this.#pending) throw new Error('worker is busy');
    const id = this.#nextId;
    this.#nextId += 1;
    const reply = new Promise((resolve, reject) => { this.#pending = { resolve, reject }; });
    const timer = setTimeout(() => {
      this.#fail(new RequestTimeout(`${op} exceeded ${timeoutMs} ms`));
      this.child.kill('SIGKILL');
    }, timeoutMs);
    const dispatchedNs = nowNs();
    this.child.stdin.write(`${JSON.stringify({ id, op, ...input })}\n`);
    try {
      const message = await reply;
      if (message.id !== id) throw new Error(`worker answered request ${message.id}, expected ${id}`);
      if (message.reply.error) throw new Error(message.reply.error);
      return { ...message.reply.value, marks: { ...message.marks, dispatchedNs, decodedNs: message.decodedNs }, outputBytes: message.outputBytes };
    } finally {
      clearTimeout(timer);
    }
  }

  async dispose() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 5000);
    await this.exited;
    clearTimeout(timer);
  }
}

export function startWorker(arm, scratch) {
  return new WorkerClient(spawn(process.execPath, ['--import', 'tsx', WORKER, arm], {
    cwd: join(import.meta.dirname, '../../..'), env: workerEnv(scratch), stdio: ['pipe', 'pipe', 'pipe'],
  }));
}

export function prepareScratch(scratch) {
  for (const directory of ['home/.overdeck', 'tmp', 'db', 'projects/synthetic', 'projects/elsewhere']) {
    mkdirSync(join(scratch, directory), { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(scratch, '.nobackup'), '');
}

/** Write one transcript and describe it for the manifest. */
export function writeTranscript(scratch, { name, seed, bytes, mix }) {
  const sentinel = sentinelFor(seed, name.replaceAll('-', ''));
  const built = buildTranscript({ seed, bytes, sentinel, mix });
  const file = join(scratch, 'projects/synthetic', `${name}.jsonl`);
  writeFixture(scratch, file, built.buffer);
  return {
    entry: { name, seed, bytes: built.buffer.length, records: built.records, sha256: sha256(built.buffer), bytesByKind: built.bytesByKind },
    job: { file, sentinel, fromOffset: 0, bytes: built.buffer.length, nextIndex: built.nextIndex },
  };
}

/** Write every transcript, and the databases that append and cleanup requests start from. */
export async function buildFixtures(scratch, plan) {
  const manifest = [];
  const add = (name, seed, bytes) => {
    const { entry, job } = writeTranscript(scratch, { name, seed, bytes });
    manifest.push(entry);
    return job;
  };
  const mixed = add('mixed', PRIMARY_SEED, plan.mixedBytes);
  const primary = add('primary', PRIMARY_SEED, plan.primaryBytes);
  const burst = [primary, ...[1, 2, 3].map((step) => add(`burst-${step}`, PRIMARY_SEED + step, plan.primaryBytes))];
  const heldOut = [add('held-out-mixed', HELD_OUT_SEED, plan.mixedBytes), add('held-out-primary', HELD_OUT_SEED, plan.primaryBytes)];

  // A real append: index the base file, keep that database, then grow the file.
  const base = add('append', PRIMARY_SEED, plan.primaryBytes);
  const tailSentinel = sentinelFor(PRIMARY_SEED, 'tail');
  const tail = buildTranscript({ seed: PRIMARY_SEED + 100, bytes: plan.appendBytes, sentinel: tailSentinel, startIndex: base.nextIndex });
  const appendTemplate = join(scratch, 'db/append-template.db');
  const cleanupTemplate = join(scratch, 'db/cleanup-template.db');
  const setup = startWorker('baseline', scratch);
  let cleanup;
  try {
    await setup.ready;
    await setup.request('open', { dbPath: appendTemplate, dimensions: 2 });
    await setup.request('index', { job: base });
    await setup.request('keep');
    appendFileSync(base.file, tail.buffer);
    manifest.push({ name: 'append-tail', seed: PRIMARY_SEED + 100, bytes: tail.buffer.length, records: tail.records, sha256: sha256(tail.buffer), bytesByKind: tail.bytesByKind });
    cleanup = writeCleanupSessions(scratch, plan);
    await setup.request('open', { dbPath: cleanupTemplate, dimensions: 2 });
    await setup.request('seedSessions', { sessions: cleanup.sessions });
    await setup.request('keep');
  } finally {
    await setup.dispose();
  }
  const append = { file: base.file, sentinel: tailSentinel, fromOffset: base.bytes, bytes: tail.buffer.length };
  return {
    manifest,
    workloads: {
      'mixed-256k': { jobs: [mixed] },
      'primary-8m': { jobs: [primary] },
      'append-256k': { jobs: [append], template: appendTemplate },
      'burst-4x8m': { jobs: burst },
      'held-out-256k': { jobs: [heldOut[0]] },
      'held-out-8m': { jobs: [heldOut[1]] },
      'cleanup-1000': { cleanup: { roots: [join(scratch, 'projects/cleanup')] }, jobs: [], template: cleanupTemplate },
    },
  };
}

/** 900 live, 90 missing and 10 moved sessions: a moved one keeps its id under another project. */
function writeCleanupSessions(scratch, plan) {
  const random = createRandom(PRIMARY_SEED);
  const sessions = [];
  for (const [kind, count] of [['live', plan.liveSessions], ['missing', plan.missingSessions], ['moved', plan.movedSessions]]) {
    for (let index = 0; index < count; index += 1) {
      const name = `${kind}-${String(index).padStart(4, '0')}`;
      const cursorPath = join(scratch, 'projects/cleanup/old-project', `${name}.jsonl`);
      const diskPath = kind === 'moved' ? join(scratch, 'projects/cleanup/new-project', `${name}.jsonl`) : cursorPath;
      mkdirSync(dirname(diskPath), { recursive: true });
      if (kind !== 'missing') writeFixture(scratch, diskPath, Buffer.from(`{"type":"user","message":{"role":"user","content":"${name}"}}\n`));
      sessions.push({ sessionId: name, cursorPath, order: random() });
    }
  }
  return { sessions: sessions.sort((a, b) => a.order - b.order).map(({ sessionId, cursorPath }) => ({ sessionId, cursorPath })) };
}

let databaseNumber = 0;

/**
 * One whole request (or a burst of queued ones) on `client`. The clock starts when
 * the jobs enter the queue and stops when the last reply is decoded. Opening,
 * checking and deleting the database happen outside it, except in a cold run.
 */
export async function runRequest({ client, scratch, workload, dimensions = 2, coldStartNs }) {
  databaseNumber += 1;
  const dbPath = join(scratch, 'db', `run-${databaseNumber}.db`);
  assertInside(scratch, dbPath);
  const open = () => client.request('open', { dbPath, template: workload.template, dimensions });
  /** Free preparation (replay reads its chunks here). A cold run subtracts its time and CPU. */
  const load = async () => {
    const start = nowNs();
    const free = { ns: 0, userUs: 0, systemUs: 0 };
    for (const job of workload.jobs) {
      const { marks } = await client.request('load', { job });
      free.userUs += marks.cpuUserUs;
      free.systemUs += marks.cpuSystemUs;
    }
    free.ns = nowNs() - start;
    return free;
  };
  if (coldStartNs === undefined) {
    await open();
    await load();
  }
  const stopSampler = startRssSampler(client.child.pid);
  let row;
  let sampled;
  try {
    let enteredNs = coldStartNs ?? nowNs();
    let free = { ns: 0, userUs: 0, systemUs: 0 };
    if (coldStartNs !== undefined) {
      await client.ready;
      await open();
      free = await load();
      enteredNs += free.ns;
    }
    const replies = [];
    // One active worker: the parent holds the queue and sends the next job on completion.
    if (workload.cleanup) replies.push(await client.request('cleanup', workload.cleanup));
    else for (const job of workload.jobs) replies.push(await client.request('index', { job }));
    sampled = stopSampler();
    const total = (field) => replies.reduce((sum, reply) => sum + (field(reply) ?? 0), 0);
    row = {
      ok: true,
      durationNs: replies.at(-1).marks.decodedNs - enteredNs,
      ...(free.ns > 0 && { excludedNs: free.ns }),
      inputBytes: workload.jobs.reduce((sum, job) => sum + job.bytes, 0),
      outputBytes: total((reply) => reply.outputBytes),
      chunks: total((reply) => reply.chunks),
      // A cold request also pays for the launch, so it is charged the CPU of the whole process life.
      cpuUserUs: coldStartNs === undefined ? total((reply) => reply.marks.cpuUserUs) : replies.at(-1).marks.lifetimeCpuUserUs - free.userUs,
      cpuSystemUs: coldStartNs === undefined ? total((reply) => reply.marks.cpuSystemUs) : replies.at(-1).marks.lifetimeCpuSystemUs - free.systemUs,
      jobs: replies.map(({ marks, indexNs, searchNs, stages, discoverNs, pruneNs, pruned, files }) => ({
        queueNs: marks.dispatchedNs - enteredNs,
        toWorkerNs: marks.receivedNs - marks.dispatchedNs,
        workerNs: marks.finishedNs - marks.receivedNs,
        serializeNs: marks.serializeNs,
        toParentNs: marks.decodedNs - marks.finishedNs - marks.serializeNs,
        completedNs: marks.decodedNs - enteredNs,
        indexNs, searchNs, discoverNs, pruneNs, pruned, files, stages,
      })),
    };
    const { digest, marks: _marks, outputBytes: _outputBytes, cursors, ...check } = await client.request('close');
    // List the cursors of a transcript run; for cleanup the count is enough, and the digest covers all of them.
    Object.assign(row, { digest, check: { ...check, cursorCount: cursors.length, cursors: cursors.length <= 4 ? cursors : undefined } });
  } catch (error) {
    sampled ??= stopSampler();
    return { ok: false, timeout: error instanceof RequestTimeout, error: error.message.replaceAll(scratch, '<scratch>'), ...sampled };
  }
  return { ...row, ...sampled };
}

function shuffled(random, items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

/**
 * Measure `arms` on one workload in blocks. Each block runs every arm once in a
 * seeded random order. Warm blocks reuse one worker per arm; cold blocks start a
 * fresh process per arm and count its launch. A failed worker is replaced.
 */
export async function runCell({ arms, workloadName, workload, scratch, plan, dimensions, onRow, start = startWorker }) {
  const random = createRandom(PRIMARY_SEED ^ [...workloadName].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7));
  const clients = new Map();
  const rows = [];
  const record = (row) => {
    rows.push(row);
    onRow?.(row);
  };
  try {
    for (let block = -plan.warmups; block < plan.warmPairs; block += 1) {
      for (const [position, arm] of shuffled(random, arms).entries()) {
        if (!clients.has(arm)) {
          clients.set(arm, start(arm, scratch));
          await clients.get(arm).ready;
        }
        const row = await runRequest({ client: clients.get(arm), scratch, workload, dimensions });
        if (!row.ok) {
          clients.get(arm).child.kill('SIGKILL');
          clients.delete(arm);
        }
        record({ workload: workloadName, phase: block < 0 ? 'warmup' : 'warm', arm, block, position, ...row });
      }
    }
  } finally {
    await Promise.all([...clients.values()].map((client) => client.dispose()));
  }
  for (let block = 0; block < plan.coldPairs; block += 1) {
    for (const [position, arm] of shuffled(random, arms).entries()) {
      const coldStartNs = nowNs();
      const client = start(arm, scratch);
      const row = await runRequest({ client, scratch, workload, dimensions, coldStartNs });
      await client.dispose();
      record({ workload: workloadName, phase: 'cold', arm, block, position, ...row });
    }
  }
  return rows;
}
