/**
 * PAN-7963: the measuring instrument of the Blood pilot. It knows no contender.
 *
 * Three processes take part. The controller (this process) starts one host per
 * arm and samples it from outside. A host (`metrics.mjs arm-host`) stands for
 * the dashboard: its main thread queues whole requests and receives structured
 * clones. Its worker thread stands for the dashboard's database worker: one
 * request at a time, loaded from the arm's module by `createArm(options)`,
 * which returns `{ run(query, probe), close?() }`. So an arm's memory and CPU
 * are those of its own process tree, and all arms cross the same boundary.
 *
 * Times are `process.hrtime.bigint()` in ms. On Linux that is one clock for
 * all processes, so marks of different processes can be compared.
 */
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { arch, cpus, loadavg, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { gunzipSync, gzipSync } from 'node:zlib';

import { createRandom } from './fixtures.mjs';

export const SAMPLE_MS = 10;
export const DEADLINE_MS = 60_000;
const TICK_MS = 10; // USER_HZ is 100 on Linux.
const SELF = fileURLToPath(import.meta.url);
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const READER = new URL('../../../src/lib/cloister/transcript-activity.ts', import.meta.url).href;

export const clock = () => Number(process.hrtime.bigint()) / 1e6;
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** The ordered form of a result: what is hashed, stored and compared. */
export const orderedActivity = (activity) => (activity === null ? null : [
  activity.firstAt, activity.lastAt, activity.model, activity.tool, activity.gateCommand, activity.queuedGate, activity.folders,
]);
export const activityDigest = (activity) => sha256(JSON.stringify(orderedActivity(activity)));

// ------------------------------------------------------------- statistics ---

/** Linear interpolation between the two nearest ranks. */
export function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const rank = (sorted.length - 1) * q;
  const low = Math.floor(rank);
  return sorted[low] + (sorted[Math.ceil(rank)] - sorted[low]) * (rank - low);
}

/** 95% interval of `statistic(control, challenger)`, resampling whole pairs. */
export function pairedBootstrap(control, challenger, statistic, { resamples = 10_000, seed = 7963 } = {}) {
  if (control.length !== challenger.length || control.length === 0) throw new Error('the bootstrap needs complete pairs');
  const random = createRandom(seed, 'bootstrap');
  const count = control.length;
  const draws = new Float64Array(resamples);
  const left = new Float64Array(count);
  const right = new Float64Array(count);
  for (let draw = 0; draw < resamples; draw += 1) {
    for (let index = 0; index < count; index += 1) {
      const pick = random.int(0, count - 1);
      left[index] = control[pick];
      right[index] = challenger[pick];
    }
    draws[draw] = statistic(left, right);
  }
  return { estimate: statistic(control, challenger), low: quantile(draws, 0.025), high: quantile(draws, 0.975) };
}

/** Share of the control's quantile that the challenger saves; 0.3 = 30% faster. */
export const saving = (q) => (control, challenger) => 1 - quantile(challenger, q) / quantile(control, q);

// ------------------------------------------------------------------ /proc ---

const readProc = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
const listProc = (path) => { try { return readdirSync(path); } catch { return []; } };

export function descendants(pid) {
  const children = listProc(`/proc/${pid}/task`)
    .flatMap((tid) => (readProc(`/proc/${pid}/task/${tid}/children`) ?? '').split(' ').filter(Boolean).map(Number));
  return children.flatMap((child) => [child, ...descendants(child)]);
}

/** Resident and high-water memory in bytes; null when the process is gone. */
function memoryOf(pid) {
  const status = readProc(`/proc/${pid}/status`);
  const field = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(status ?? '')?.[1] ?? NaN) * 1024;
  const rss = field('VmRSS');
  return Number.isNaN(rss) ? null : { rss, peak: field('VmHWM') };
}

/** user, system and reaped children's CPU from stat (10 ms steps), and exact on-CPU time of the live threads. */
function cpuOf(pid) {
  const stat = readProc(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
  const onCpuNs = listProc(`/proc/${pid}/task`)
    .reduce((sum, tid) => sum + Number((readProc(`/proc/${pid}/task/${tid}/schedstat`) ?? '0').split(' ')[0]), 0);
  return { userMs: fields[11] * TICK_MS, systemMs: fields[12] * TICK_MS, reapedMs: (fields[13] + fields[14]) * TICK_MS, onCpuMs: onCpuNs / 1e6 };
}

/** Samples a process tree every 10 ms. Between two samples it is blind; VmHWM covers each process alone. */
export function startSampler(rootPid) {
  const startedAt = clock();
  const names = new Map([[rootPid, 'node']]);
  let samples = 0;
  let peakRss = 0;
  const sample = () => {
    let total = 0;
    for (const pid of [rootPid, ...descendants(rootPid)]) {
      if (!names.has(pid)) names.set(pid, 'child');
      total += memoryOf(pid)?.rss ?? 0;
    }
    samples += 1;
    peakRss = Math.max(peakRss, total);
  };
  for (const pid of [rootPid, ...descendants(rootPid)]) {
    try { writeFileSync(`/proc/${pid}/clear_refs`, '5'); } catch { /* the peak then covers the whole life of the process */ }
  }
  sample();
  const timer = setInterval(sample, SAMPLE_MS);
  return () => {
    clearInterval(timer);
    sample();
    const peakByProcess = {};
    for (const [pid, name] of names) peakByProcess[name] = Math.max(peakByProcess[name] ?? 0, memoryOf(pid)?.peak ?? 0);
    return { samples, expectedSamples: Math.floor((clock() - startedAt) / SAMPLE_MS) + 2, peakRss, peakByProcess };
  };
}

// -------------------------------------------------------- the current arm ---

/** Replaces `node:fs` functions for the modules that import them by name, runs `job` and puts them back. */
async function withPatchedFs(patch, job) {
  const saved = Object.fromEntries(Object.keys(patch).map((name) => [name, fs[name]]));
  Object.assign(fs, patch);
  syncBuiltinESMExports();
  try { return await job(); } finally {
    Object.assign(fs, saved);
    syncBuiltinESMExports();
  }
}

/** Counts JSON.parse during `job`. */
async function withTimedParse(probe, job) {
  const { parse } = JSON;
  Object.assign(probe, { jsonParseMs: 0, jsonParses: 0 });
  JSON.parse = (text, reviver) => {
    const startedAt = clock();
    try { return parse(text, reviver); } finally {
      probe.jsonParseMs += clock() - startedAt;
      probe.jsonParses += 1;
    }
  };
  try { return await job(); } finally { JSON.parse = parse; }
}

/** The unchanged reader with its calls into Node timed. Reads overlap decoding and parsing. */
function runInstrumented(read, query, probe) {
  Object.assign(probe, { discoveryMs: 0, readOpMs: 0, readOps: 0, bytesRead: 0 });
  const { createReadStream, readdirSync: readDirectory, open, read: readFile, close } = fs;
  return withPatchedFs({
    readdirSync: (...args) => {
      const startedAt = clock();
      try { return readDirectory(...args); } finally { probe.discoveryMs += clock() - startedAt; }
    },
    createReadStream: (path, options) => createReadStream(path, {
      ...options,
      fs: {
        open,
        close,
        read: (fd, buffer, offset, length, position, done) => {
          const startedAt = clock();
          readFile(fd, buffer, offset, length, position, (error, bytesRead, data) => {
            probe.readOpMs += clock() - startedAt;
            probe.readOps += 1;
            probe.bytesRead += bytesRead ?? 0;
            done(error, bytesRead, data);
          });
        },
      },
    }),
  }, () => withTimedParse(probe, () => read(query)));
}

/** A read stream over bytes that are already in memory, in the chunk size of the real one. */
function memoryStream(content, options) {
  let offset = 0;
  const stream = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      this.push(offset < content.length ? content.subarray(offset, offset += 64 * 1024) : null);
    },
  });
  if (options?.encoding) stream.setEncoding(options.encoding);
  return stream;
}

/**
 * `current` is the shipped reader, unchanged. The others explain its cost and
 * are never subtracted from it: `read-only` streams the files and drops the
 * bytes, `lines` splits decoded lines from memory, `memory` runs the shipped
 * reader on files that are in memory.
 */
export async function createArm({ variant = 'current' } = {}) {
  const { readTranscriptActivity } = await import(READER);
  const { claudeSessionDirForTranscript, listClaudeSessionSubagentTranscripts } = await import('../../../src/lib/runtimes/storage/claude-code.ts');
  const filesOf = ({ path }) => {
    const folder = claudeSessionDirForTranscript(path, path.split('/').at(-1).replace(/\.jsonl$/, ''));
    return [path, ...(folder ? listClaudeSessionSubagentTranscripts(folder).transcripts : [])];
  };
  const held = new Map();
  const load = (path) => {
    if (!held.has(path)) held.set(path, readFileSync(path));
    return held.get(path);
  };
  const variants = {
    current: (query, probe) => (probe ? runInstrumented(readTranscriptActivity, query, probe) : readTranscriptActivity(query)),
    'read-only': async (query) => {
      let bytes = 0;
      for (const path of filesOf(query)) for await (const chunk of fs.createReadStream(path)) bytes += chunk.length;
      return { bytes };
    },
    lines: async (query) => {
      let lines = 0;
      for (const path of filesOf(query)) {
        for await (const line of createInterface({ input: memoryStream(load(path), { encoding: 'utf8' }), crlfDelay: Infinity })) lines += line ? 1 : 0;
      }
      return { lines };
    },
    memory: (query, probe) => {
      for (const path of filesOf(query)) load(path);
      const job = () => readTranscriptActivity(query);
      return withPatchedFs({ createReadStream: (path, options) => memoryStream(load(path), options) }, () => (probe ? withTimedParse(probe, job) : job()));
    },
  };
  if (!variants[variant]) throw new Error(`unknown variant ${variant}`);
  return { run: variants[variant] };
}

// ------------------------------------------------------------ worker side ---

/** One request at a time, like `dashboard-db-worker.ts`. */
async function serveArm({ module, options }) {
  // `--import tsx` prepares the main thread only.
  const { register } = await import('tsx/esm/api');
  register();
  const { createArm: create } = await import(module);
  const arm = await create(options);
  const queue = [];
  let active = false;
  const drain = async () => {
    if (active) return;
    active = true;
    for (let request = queue.shift(); request; request = queue.shift()) {
      const { id, query, probed, receivedAt } = request;
      const probe = probed ? {} : null;
      const startedAt = clock();
      let answer;
      try { answer = { id, startedAt, result: await arm.run(query, probe) }; } catch (error) { answer = { id, startedAt, error: String(error?.message ?? error) }; }
      if (probe) Object.assign(answer, { receivedAt, probe, endedAt: clock() });
      parentPort.postMessage(answer);
      if (probe) parentPort.postMessage({ id, postedAt: clock() });
    }
    active = false;
  };
  parentPort.on('message', async (message) => {
    if (message.close) {
      await arm.close?.();
      process.exit(0);
    }
    queue.push({ ...message, receivedAt: message.probed ? clock() : 0 });
    void drain();
  });
  parentPort.postMessage({ ready: true });
}

// -------------------------------------------------------------- host side ---

function cpuSnapshot() {
  const { user, system } = process.cpuUsage();
  const children = new Map(descendants(process.pid).map((pid) => [pid, cpuOf(pid)]));
  return { user, system, reapedMs: cpuOf(process.pid)?.reapedMs ?? 0, children };
}

const NO_CPU = { user: 0, system: 0, reapedMs: 0, children: new Map() };

/** Exact for Node; for a child both the 10 ms counters and the exact on-CPU time. A child that ended is in `reapedMs`. */
function cpuBetween(before, after) {
  const cpu = {
    nodeUserMs: (after.user - before.user) / 1e3, nodeSystemMs: (after.system - before.system) / 1e3,
    childUserMs: 0, childSystemMs: 0, childOnCpuMs: 0, reapedMs: after.reapedMs - before.reapedMs,
  };
  for (const [pid, now] of after.children) {
    if (!now) continue;
    const then = before.children.get(pid);
    cpu.childUserMs += now.userMs - (then?.userMs ?? 0);
    cpu.childSystemMs += now.systemMs - (then?.systemMs ?? 0);
    cpu.childOnCpuMs += now.onCpuMs - (then?.onCpuMs ?? 0);
  }
  return cpu;
}

function serveHost() {
  let worker;
  let batch = null;
  let idleFrom = null;
  const finishIfDone = () => {
    if (!batch || batch.jobs.some((job) => job.doneAt === undefined || (batch.probed && job.postedAt === undefined && !job.error))) return;
    process.send({ type: 'finished', enqueuedAt: batch.enqueuedAt, cpu: cpuBetween(batch.before, cpuSnapshot()), jobs: batch.jobs.map(({ result: _result, ...job }) => job) });
  };
  const handlers = {
    init: ({ arm }) => {
      worker = new Worker(new URL(import.meta.url), { workerData: { role: 'blood-activity-arm', ...arm } });
      worker.on('message', (message) => {
        const doneAt = clock();
        if (message.ready) return process.send({ type: 'ready' });
        const job = batch.jobs[message.id];
        Object.assign(job, message, message.postedAt === undefined ? { doneAt } : {});
        return finishIfDone();
      });
      worker.on('error', (error) => { process.stderr.write(`${error.stack}\n`); process.exit(3); });
    },
    batch: ({ queries, probed, cold }) => {
      batch = { probed, before: cold ? NO_CPU : cpuSnapshot(), jobs: queries.map(() => ({})), enqueuedAt: clock() };
      queries.forEach((query, id) => {
        worker.postMessage({ id, query, probed });
        if (probed) batch.jobs[id].dispatchedAt = clock();
      });
    },
    // Outside the timed part, after the controller has stopped sampling.
    verify: () => process.send({
      type: 'verified', results: batch.jobs.map(({ result, error }) => (error ? null : { digest: activityDigestOrValue(result), outputBytes: serialize(result).length })),
    }),
    idleStart: () => { idleFrom = cpuSnapshot(); process.send({ type: 'idleStarted' }); },
    idleEnd: () => process.send({ type: 'idleEnded', cpu: cpuBetween(idleFrom, cpuSnapshot()) }),
    close: () => { worker.once('exit', () => process.exit(0)); worker.postMessage({ close: true }); },
  };
  process.on('message', (message) => handlers[message.type](message));
}

/** The profile variants return a count, not an activity. */
const activityDigestOrValue = (result) => (result && !('model' in result) ? result : activityDigest(result));

// -------------------------------------------------------- controller side ---

/** Nothing of the operator's environment but the way to `node`, so no credential and no live home can leak in. */
export const isolatedEnv = (scratch) => ({
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: join(scratch, 'home'), TMPDIR: join(scratch, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC', OVERDECK_GATE_ADMITTED: '1',
});

/** One arm in a process tree of its own. */
export class ArmHost {
  constructor(arm, scratch, { deadlineMs = DEADLINE_MS } = {}) {
    this.arm = arm;
    this.deadlineMs = deadlineMs;
    this.spawnedAt = clock();
    this.stderr = '';
    this.waiting = null;
    this.failure = null;
    this.child = fork(SELF, ['arm-host'], { cwd: REPO_ROOT, env: isolatedEnv(scratch), execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-8_192); });
    this.exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.child.once('exit', (code, signal) => this.#settle({ failure: `host exited (${signal ?? code})` }));
    this.child.on('message', (message) => { if (message.type !== 'ready') this.#settle(message); });
    this.child.send({ type: 'init', arm: { module: arm.module, options: arm.options ?? {} } });
  }

  #settle(message) {
    if (message.failure) this.failure ??= message.failure;
    const { waiting } = this;
    this.waiting = null;
    waiting?.(message);
  }

  /** Sends and waits for the answer; a failure is an answer too. */
  #ask(message) {
    if (this.failure) return Promise.resolve({ failure: this.failure });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#settle({ failure: 'timeout' });
        this.kill();
      }, this.deadlineMs);
      this.waiting = (answer) => { clearTimeout(timer); resolve(answer); };
      this.child.send(message);
    });
  }

  /** Runs the queries as one burst and returns a row without its labels. */
  async batch(queries, { probed = false, cold = false } = {}) {
    const stop = startSampler(this.child.pid);
    const answer = await this.#ask({ type: 'batch', queries, probed, cold });
    const memory = stop();
    if (answer.failure) return { ok: false, error: answer.failure, memory };
    const verified = await this.#ask({ type: 'verify' });
    if (verified.failure) return { ok: false, error: verified.failure, memory };
    const { enqueuedAt, cpu } = answer;
    const jobs = answer.jobs.map((job, index) => ({
      ms: job.doneAt - enqueuedAt,
      waitMs: job.startedAt - enqueuedAt,
      ...(job.error ? { error: job.error } : verified.results[index]),
      ...(job.probe && { stages: {
        dispatchMs: job.dispatchedAt - enqueuedAt, toWorkerMs: job.receivedAt - enqueuedAt, queuedMs: job.startedAt - job.receivedAt,
        workMs: job.endedAt - job.startedAt, serializeMs: job.postedAt - job.endedAt, transportMs: job.doneAt - job.postedAt, ...job.probe,
      } }),
    }));
    const lastDoneAt = Math.max(...answer.jobs.map((job) => job.doneAt));
    const failed = jobs.find((job) => job.error);
    return {
      ok: !failed, ...(failed && { error: failed.error }),
      ms: lastDoneAt - (cold ? this.spawnedAt : enqueuedAt), ...(cold && { fromEnqueueMs: lastDoneAt - enqueuedAt }),
      cpu, cpuMs: cpu.nodeUserMs + cpu.nodeSystemMs + cpu.childOnCpuMs + cpu.reapedMs, memory, jobs,
    };
  }

  /** CPU and memory of the arm while it has nothing to do. */
  async idle(ms) {
    await this.#ask({ type: 'idleStart' });
    const stop = startSampler(this.child.pid);
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    const memory = stop();
    const { cpu, failure } = await this.#ask({ type: 'idleEnd' });
    return failure ? { ok: false, error: failure, memory } : { ok: true, ms, cpu, cpuMs: cpu.nodeUserMs + cpu.nodeSystemMs + cpu.childOnCpuMs + cpu.reapedMs, memory, jobs: [] };
  }

  kill() {
    for (const pid of [...descendants(this.child.pid), this.child.pid]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  async close() {
    if (!this.failure) this.child.send({ type: 'close' });
    const timer = setTimeout(() => this.kill(), 5_000);
    await this.exited;
    clearTimeout(timer);
  }
}

export const CURRENT_ARM = { name: 'current', module: import.meta.url };
export const BURST = 4;
export const PLAN = { warmups: 5, warmPairs: 50, coldPairs: 10, bursts: 20, probes: 20 };

/**
 * Measures one cell for the given arms. In each block every arm runs once, in
 * an order drawn from the seed; the hosts of the other arms are idle then.
 * `expected` is the digest of the shipped reader; a row that differs is not ok.
 */
export async function measureCell({ cell, query, expected, arms, plan = PLAN, scratch, seed, record }) {
  const random = createRandom(seed, `order:${cell}:${plan.key ?? ''}`);
  const shuffled = () => arms.map((arm) => [random.next(), arm]).sort((a, b) => a[0] - b[0]).map(([, arm]) => arm);
  const label = (row, arm, phase, block, position) => {
    const wrong = row.ok && row.jobs.some((job) => job.digest !== expected);
    record({ phase, cell, arm: arm.name, block, position, load1: loadavg()[0], ...row, ...(wrong && { ok: false, error: 'wrong result' }) });
  };
  const blocks = async (phase, count, run) => {
    for (let block = 0; block < count; block += 1) {
      for (const [position, arm] of shuffled().entries()) label(await run(arm, block), arm, phase, block, position);
    }
  };

  // Fills the transpiler's cache, which belongs to this harness and not to an arm.
  for (const arm of arms) {
    const host = new ArmHost(arm, scratch);
    label(await host.batch([query], { cold: true }), arm, 'prime', 0, 0);
    await host.close();
  }
  await blocks('cold', plan.coldPairs, async (arm) => {
    const host = new ArmHost(arm, scratch);
    try { return await host.batch([query], { cold: true }); } finally { await host.close(); }
  });

  const hosts = new Map();
  /** An arm that broke gets a new host, warmed again, so one failure stays one failed sample. */
  const hostOf = async (arm) => {
    if (!hosts.has(arm.name) || hosts.get(arm.name).failure) {
      const host = new ArmHost(arm, scratch);
      hosts.set(arm.name, host);
      for (let warmup = 0; warmup < plan.warmups; warmup += 1) label(await host.batch([query]), arm, 'warmup', warmup, 0);
    }
    return hosts.get(arm.name);
  };
  try {
    for (const arm of arms) await hostOf(arm);
    await blocks('warm', plan.warmPairs, async (arm) => (await hostOf(arm)).batch([query]));
    await blocks('burst', plan.bursts, async (arm) => (await hostOf(arm)).batch(Array(BURST).fill(query)));
    for (let block = 0; block < plan.probes; block += 1) {
      for (const [position, arm] of shuffled().entries()) {
        const host = await hostOf(arm);
        const order = random.chance(0.5) ? [true, false] : [false, true];
        for (const probed of order) label(await host.batch([query], { probed }), arm, probed ? 'probe' : 'probe-control', block, position);
      }
    }
  } finally {
    await Promise.all([...hosts.values()].map((host) => host.close()));
  }
}

// ---------------------------------------------------------------- summary ---

const round = (value) => (value === null ? null : Math.round(value * 1e4) / 1e4);
/** Rows as they are stored, with 0.1 µs steps. Tables come from these, so they can be computed again. */
export const storedRows = (rows) => JSON.parse(JSON.stringify(rows, (_key, value) => (typeof value === 'number' ? round(value) : value)));
export const spread = (values) => ({
  n: values.length, p50: round(quantile(values, 0.5)), p95: round(quantile(values, 0.95)), min: round(quantile(values, 0)), max: round(quantile(values, 1)),
});

/** One line per cell, arm and phase; unlike cells are never pooled. */
export function summarize(rows, cells) {
  const groups = Map.groupBy(rows, (row) => `${row.cell} ${row.arm} ${row.phase}`);
  return [...groups.values()].map((group) => {
    const { cell, arm, phase } = group[0];
    const good = group.filter((row) => row.ok);
    const { bytes, records } = cells.find((entry) => entry.id === cell);
    const times = good.map((row) => row.ms);
    const jobsPerRow = phase === 'burst' ? BURST : 1;
    const stageNames = [...new Set(good.flatMap((row) => row.jobs.flatMap((job) => Object.keys(job.stages ?? {}))))];
    return {
      cell, arm, phase,
      failures: group.filter((row) => !row.ok && row.error !== 'timeout').length,
      timeouts: group.filter((row) => row.error === 'timeout').length,
      ms: spread(times),
      ...(phase === 'cold' && { fromEnqueueMs: spread(good.map((row) => row.fromEnqueueMs)) }),
      ...(phase === 'burst' && { waitMsByPosition: Array.from({ length: BURST }, (_, index) => spread(good.map((row) => row.jobs[index].waitMs))) }),
      ...(phase !== 'idle' && times.length > 0 && {
        mibPerSecond: round((bytes * jobsPerRow) / 1024 ** 2 / (quantile(times, 0.5) / 1e3)),
        recordsPerSecond: Math.round((records * jobsPerRow) / (quantile(times, 0.5) / 1e3)),
      }),
      cpuMs: spread(good.map((row) => row.cpuMs)),
      cpuParts: Object.fromEntries(Object.keys(good[0]?.cpu ?? {}).map((name) => [name, round(good.reduce((sum, row) => sum + row.cpu[name], 0) / good.length)])),
      peakRssMiB: spread(good.map((row) => row.memory.peakRss / 1024 ** 2)),
      peakByProcessMiB: Object.fromEntries([...new Set(good.flatMap((row) => Object.keys(row.memory.peakByProcess)))]
        .map((name) => [name, spread(good.map((row) => (row.memory.peakByProcess[name] ?? 0) / 1024 ** 2))])),
      missedSamples: good.reduce((sum, row) => sum + Math.max(0, row.memory.expectedSamples - row.memory.samples), 0),
      ...(stageNames.length > 0 && { stages: Object.fromEntries(stageNames.map((name) => [name, round(quantile(good.flatMap((row) => row.jobs.map((job) => job.stages[name] ?? 0)), 0.5))])) }),
    };
  });
}

/** Hardware, load and versions. No host name, no user and no path. */
export const describeMachine = () => ({
  node: process.version, v8: process.versions.v8, os: `${process.platform} ${release()} ${arch()}`, cpu: cpus()[0]?.model, cores: cpus().length,
  memoryGiB: Math.round(totalmem() / 1024 ** 3), loadavg: loadavg(), sampleMs: SAMPLE_MS, clockTickMs: TICK_MS,
});

// --------------------------------------------------------------- evidence ---

/** The revision studied in the plan; a run on another one must show that the reader is the same. */
export const BASELINE_COMMIT = '02ec0da2b67904f049e658c1e5aebbb115058f0b';
export const READER_SOURCES = ['src/lib/cloister/transcript-activity.ts', 'src/lib/runtimes/storage/claude-code.ts'];

const git = (...args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

/** Revision, changed files and the hash of every source the numbers depend on. */
export const describeCode = (benchmarkFiles) => ({
  baselineCommit: BASELINE_COMMIT,
  head: git('rev-parse', 'HEAD')[0],
  readerChangedSinceBaseline: git('diff', '--name-only', BASELINE_COMMIT, '--', ...READER_SOURCES),
  dirtyPaths: git('status', '--porcelain').map((line) => line.slice(3)),
  sha256: Object.fromEntries([...READER_SOURCES, ...benchmarkFiles.map((name) => `benchmarks/blood/activity/${name}`)]
    .map((path) => [path, sha256(readFileSync(join(REPO_ROOT, path)))])),
});

/** `<name>.jsonl.gz` holds the raw rows and `<name>.json` the manifest with its hash. Neither is ever overwritten. */
export function writeEvidence(folder, name, manifest, rows) {
  const raw = gzipSync(rows.map((row) => `${JSON.stringify(row)}\n`).join(''), { level: 9 });
  writeFileSync(join(folder, `${name}.jsonl.gz`), raw, { flag: 'wx' });
  const full = { ...manifest, raw: { file: `${name}.jsonl.gz`, rows: rows.length, sha256: sha256(raw) } };
  writeFileSync(join(folder, `${name}.json`), `${JSON.stringify(full, null, 1)}\n`, { flag: 'wx' });
  return full;
}

/** Reads evidence back; a raw file that is not the one of the manifest is refused. */
export function readEvidence(folder, name) {
  const manifest = JSON.parse(readFileSync(join(folder, `${name}.json`), 'utf8'));
  const raw = readFileSync(join(folder, manifest.raw.file));
  if (sha256(raw) !== manifest.raw.sha256) throw new Error(`${manifest.raw.file} does not have the recorded SHA-256`);
  const rows = gunzipSync(raw).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  if (rows.length !== manifest.raw.rows) throw new Error(`${manifest.raw.file} has ${rows.length} rows, not ${manifest.raw.rows}`);
  return { manifest, rows };
}

if (isMainThread && process.argv[1] === SELF && process.argv[2] === 'arm-host') serveHost();
if (!isMainThread && workerData?.role === 'blood-activity-arm') void serveArm(workerData); // Not awaited: the current arm is in this very module.
