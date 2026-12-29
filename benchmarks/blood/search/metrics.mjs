/** Statistics, process sampling and evidence files for the search pilot (PAN-7964). */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, loadavg, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { createRandom, sha256 } from './corpus.mjs';

/** The revision the plan was written against. */
export const BASELINE_COMMIT = '02ec0da2b67904f049e658c1e5aebbb115058f0b';
export const BOOTSTRAP_RESAMPLES = 10_000;
export const BOOTSTRAP_SEED = 7963;
export const SAMPLE_INTERVAL_MS = 10;
/** hrtime.bigint is CLOCK_MONOTONIC on Linux, so marks from two processes share one clock. */
export const nowNs = () => Number(process.hrtime.bigint());

/** Linear-interpolated quantile. */
export function quantile(values, q) {
  if (values.length === 0) throw new Error('quantile of an empty list');
  const sorted = Float64Array.from(values).sort();
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

export const median = (values) => quantile(values, 0.5);
const sum = (values) => values.reduce((total, value) => total + value, 0);

/**
 * Savings of `challenger` against `control` at quantile `q`, with a 95% paired
 * bootstrap interval. Pairs are resampled whole, so shared load noise stays paired.
 */
export function pairedSavings(pairs, q, { resamples = BOOTSTRAP_RESAMPLES, seed = BOOTSTRAP_SEED } = {}) {
  if (pairs.length === 0) throw new Error('no pairs');
  const point = (sample) => {
    const control = quantile(sample.map((pair) => pair.control), q);
    const challenger = quantile(sample.map((pair) => pair.challenger), q);
    return { absolute: control - challenger, relative: 1 - challenger / control };
  };
  const random = createRandom(seed);
  const absolute = new Float64Array(resamples);
  const relative = new Float64Array(resamples);
  for (let index = 0; index < resamples; index += 1) {
    const drawn = point(Array.from(pairs, () => pairs[Math.floor(random() * pairs.length)]));
    absolute[index] = drawn.absolute;
    relative[index] = drawn.relative;
  }
  const interval = (values) => [quantile(values, 0.025), quantile(values, 0.975)];
  const estimate = point(pairs);
  return { absolute: estimate.absolute, absoluteCi: interval(absolute), relative: estimate.relative, relativeCi: interval(relative) };
}

/** Match both arms by block. A block where either arm failed gives no pair. */
export function pairRows(rows, controlArm, challengerArm, field = 'durationNs') {
  const byBlock = new Map();
  for (const row of rows) {
    if (!row.ok) continue;
    const entry = byBlock.get(row.block) ?? {};
    entry[row.arm] = row[field];
    byBlock.set(row.block, entry);
  }
  return [...byBlock.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, entry]) => entry[controlArm] !== undefined && entry[challengerArm] !== undefined)
    .map(([, entry]) => ({ control: entry[controlArm], challenger: entry[challengerArm] }));
}

/** Per-arm summary of one workload and phase. Failures are counted, never dropped silently. */
export function summarizeArm(rows) {
  const good = rows.filter((row) => row.ok);
  const base = {
    samples: rows.length,
    failures: rows.length - good.length,
    timeouts: rows.filter((row) => row.timeout).length,
    incompleteSamples: good.filter((row) => row.rssSamples === 0).length,
  };
  if (good.length === 0) return base;
  const pick = (field) => good.map((row) => row[field]);
  const duration = pick('durationNs');
  return {
    ...base,
    medianNs: median(duration),
    p95Ns: quantile(duration, 0.95),
    minNs: Math.min(...duration),
    maxNs: Math.max(...duration),
    throughputMiBPerSecond: sum(pick('inputBytes')) / 1048576 / (sum(duration) / 1e9),
    chunksPerRequest: median(pick('chunks')),
    inputBytes: median(pick('inputBytes')),
    outputBytes: median(pick('outputBytes')),
    cpuUserMedianUs: median(pick('cpuUserUs')),
    cpuSystemMedianUs: median(pick('cpuSystemUs')),
    peakCombinedRssBytes: Math.max(...pick('peakCombinedRssBytes')),
    peakCombinedRssMedianBytes: median(pick('peakCombinedRssBytes')),
    digests: [...new Set(pick('digest'))].sort(),
  };
}

/** One request per arm on the second seed, for parity only. */
export const HELD_OUT_WORKLOADS = ['held-out-256k', 'held-out-8m'];

/** Every arm must store the same rows, cursors, vectors and hits for one workload. */
export function assertParity(rows) {
  const digests = new Map();
  for (const row of rows.filter((candidate) => candidate.kind === 'request' && candidate.ok)) {
    const expected = digests.get(row.workload) ?? row.digest;
    if (row.digest !== expected) throw new Error(`parity failure: ${row.arm} differs on ${row.workload}`);
    if (row.check.externalCalls !== 0) throw new Error(`${row.arm} made ${row.check.externalCalls} external calls`);
    digests.set(row.workload, expected);
  }
  return Object.fromEntries(digests);
}

/** Per workload and phase, one summary for each arm. Unlike sizes are never pooled. */
export function summarizeCells(rows) {
  const cells = {};
  for (const row of rows) {
    if (row.kind !== 'request' || row.phase === 'warmup') continue;
    ((cells[row.workload] ??= {})[row.phase] ??= {})[row.arm] ??= [];
    cells[row.workload][row.phase][row.arm].push(row);
  }
  for (const phases of Object.values(cells)) {
    for (const arms of Object.values(phases)) {
      for (const [arm, armRows] of Object.entries(arms)) arms[arm] = summarizeArm(armRows);
    }
  }
  return cells;
}

function readRss(pid) {
  return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096;
}

function processTree(pid) {
  const pids = [pid];
  for (let index = 0; index < pids.length; index += 1) {
    try {
      const children = readFileSync(`/proc/${pids[index]}/task/${pids[index]}/children`, 'utf8');
      pids.push(...children.split(' ').filter(Boolean).map(Number));
    } catch { /* the process ended between two reads */ }
  }
  return pids;
}

/**
 * Sample the resident memory of `pid` and its descendants every 10 ms from
 * outside the worker. A spike shorter than the interval can be missed, and pages
 * shared by two processes count twice.
 */
export function startRssSampler(pid, intervalMs = SAMPLE_INTERVAL_MS) {
  let samples = 0;
  let peakCombined = 0;
  const peakByProcess = new Map();
  const sample = () => {
    let combined = 0;
    for (const [index, id] of processTree(pid).entries()) {
      try {
        const rss = readRss(id);
        combined += rss;
        const label = index === 0 ? 'worker' : `child${index}`;
        peakByProcess.set(label, Math.max(peakByProcess.get(label) ?? 0, rss));
      } catch { /* the process ended between two reads */ }
    }
    if (combined === 0) return;
    samples += 1;
    peakCombined = Math.max(peakCombined, combined);
  };
  sample();
  const timer = setInterval(sample, intervalMs);
  return () => {
    clearInterval(timer);
    sample();
    return { rssSamples: samples, peakCombinedRssBytes: peakCombined, peakRssByProcess: Object.fromEntries(peakByProcess) };
  };
}

const ABSOLUTE_PATH = /(?:^|["\s(:=])\/(?:home|tmp|Users|root|var|mnt|dev|private)\//;

/** Refuse to write evidence that names a path on this machine. */
export function assertNoMachinePaths(text) {
  const match = ABSOLUTE_PATH.exec(text);
  if (match) throw new Error(`evidence contains a machine path near: ${text.slice(Math.max(0, match.index - 20), match.index + 60)}`);
}

export function encodeRows(rows) {
  const text = rows.map((row) => `${JSON.stringify(row)}\n`).join('');
  assertNoMachinePaths(text);
  return gzipSync(text, { level: 9 });
}

export const decodeRows = (buffer) => gunzipSync(buffer).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

export const describeRows = (path, buffer, rows) => ({ path, sha256: sha256(buffer), bytes: buffer.length, rows: rows.length });

export const PRODUCT_SOURCES = [
  'src/lib/conversation-search/chunker.ts',
  'src/lib/conversation-search/indexer.ts',
  'src/lib/conversation-search/transcript-paths.ts',
  'src/lib/overdeck/conversations-search.ts',
  'src/lib/database/conversation-embeddings-db.ts',
  'src/lib/database/driver.ts',
];

/** Everything needed to tell which code, machine and options produced a run. */
export function collectManifest({ repoRoot, experimentFiles, runId, options, scratchFilesystem }) {
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const lines = (text) => text.split('\n').filter(Boolean);
  const require = createRequire(join(repoRoot, 'package.json'));
  const version = (name) => JSON.parse(readFileSync(join(repoRoot, 'node_modules', name, 'package.json'), 'utf8')).version;
  const hashes = (files) => Object.fromEntries(files.map((file) => [file, sha256(readFileSync(join(repoRoot, file)))]));
  const { DatabaseSync } = require('node:sqlite');
  const memory = new DatabaseSync(':memory:');
  const sqlite = memory.prepare('SELECT sqlite_version() AS version').get().version;
  memory.close();
  return {
    runId,
    startedAt: new Date().toISOString(),
    git: {
      head: git('rev-parse', 'HEAD'),
      baselineCommit: BASELINE_COMMIT,
      productFilesChangedSinceBaseline: lines(git('diff', '--name-only', BASELINE_COMMIT, '--', 'src', 'package.json', 'bun.lock')),
      dirty: lines(git('status', '--porcelain', '--untracked-files=all')),
    },
    sourceSha256: hashes(PRODUCT_SOURCES),
    experimentSha256: hashes(experimentFiles),
    runtime: { node: process.version, v8: process.versions.v8, sqlite, sqliteVec: version('sqlite-vec'), tsx: version('tsx') },
    build: 'no build: the repository tsx loader runs the TypeScript sources with default Node flags',
    machine: {
      platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model, logicalCpus: cpus().length,
      memoryBytes: totalmem(), scratchFilesystem, loadAverageAtStart: loadavg(),
    },
    options,
  };
}
