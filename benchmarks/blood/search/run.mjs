#!/usr/bin/env node
/**
 * Conversation-search pilot (PAN-7964).
 *
 *   node scripts/gate-admitted.mjs chain:blood-search -- node --import tsx benchmarks/blood/search/run.mjs MODE [--publish]
 *
 * `baseline` measures the unmodified indexer. `compare` measures the ceiling: the
 * same indexer with free extraction, and then decides whether a native arm may
 * be built. `verify` checks the stored evidence and needs no gate. None of them
 * needs an API key or network. Evidence is written below the managed scratch
 * directory; `--publish` also copies it beside this file.
 */
import { copyFileSync, mkdirSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join, relative } from 'node:path';

import { createScratch, managedScratchRoot } from './corpus.mjs';
import { buildFixtures, FULL_PLAN, prepareScratch, runCell, startWorker } from './harness.mjs';
import {
  assertNoMachinePaths, assertParity, collectManifest, describeRows, encodeRows, HELD_OUT_WORKLOADS, nowNs, pairedSavings, pairRows, quantile, summarizeCells,
} from './metrics.mjs';

export const REPO_ROOT = join(import.meta.dirname, '../../..');
export const BASELINE_WORKLOADS = ['mixed-256k', 'primary-8m', 'append-256k', 'burst-4x8m', 'cleanup-1000'];
const STAGE_WORKLOADS = ['mixed-256k', 'primary-8m', 'append-256k'];
const FILESYSTEMS = { 0xef53: 'ext4', 0x01021994: 'tmpfs', 0x9123683e: 'btrfs', 0x58465342: 'xfs' };

const mean = (values) => values.reduce((total, value) => total + value, 0) / values.length;

/** Mean time per stage of the instrumented runs. Means add up to the whole request; medians would not. */
export function stageBreakdown(rows, workload) {
  const jobs = rows
    .filter((row) => row.kind === 'request' && row.workload === workload && row.arm === 'instrumented' && row.phase === 'warm' && row.ok)
    .map((row) => ({ durationNs: row.durationNs, ...row.jobs[0] }));
  const of = (field) => mean(jobs.map(field));
  const transactionInner = (job) => job.stages.upsertChunkNs + job.stages.upsertEmbeddingNs + job.stages.cursorInTransactionNs;
  const breakdown = {
    requestNs: of((job) => job.durationNs),
    toWorkerNs: of((job) => job.queueNs + job.toWorkerNs),
    cursorLookupNs: of((job) => job.stages.getCursorNs),
    embedNs: of((job) => job.stages.embedNs),
    chunkWritesNs: of((job) => job.stages.upsertChunkNs),
    vectorWritesNs: of((job) => job.stages.upsertEmbeddingNs),
    cursorWritesNs: of((job) => job.stages.cursorInTransactionNs + job.stages.cursorOutsideNs),
    commitAndLoopNs: of((job) => job.stages.transactionNs - transactionInner(job)),
    searchNs: of((job) => job.searchNs),
    unattributedIndexNs: of((job) => job.indexNs - job.stages.getCursorNs - job.stages.embedNs - job.stages.transactionNs - job.stages.cursorOutsideNs),
    toParentNs: of((job) => job.serializeNs + job.toParentNs),
  };
  const known = Object.entries(breakdown).reduce((total, [name, value]) => (name === 'requestNs' ? total : total + value), 0);
  return { samples: jobs.length, ...breakdown, workerGlueNs: breakdown.requestNs - known };
}

/** Standalone passes over the same bytes. They show what the unattributed index time can contain. */
export function standaloneStages(rows, workload) {
  const samples = rows.filter((row) => row.kind === 'stage' && row.workload === workload);
  const fields = ['rawReadNs', 'lineSplitNs', 'lastOffsetScanNs', 'chunkCpuNs', 'chunkStreamNs'];
  return {
    samples: samples.length,
    ...Object.fromEntries(fields.map((field) => {
      const values = samples.map((sample) => sample[field]);
      return [field, { mean: mean(values), median: quantile(values, 0.5), p95: quantile(values, 0.95) }];
    })),
  };
}

/** Cleanup counts come from the database before and after, not from the function's own return value. */
export function summarizeCleanup(rows, plan) {
  const cleanup = rows.filter((row) => row.kind === 'request' && row.workload === 'cleanup-1000' && row.ok && row.phase === 'warm');
  const instrumented = cleanup.filter((row) => row.arm === 'instrumented').map((row) => row.jobs[0]);
  const total = plan.liveSessions + plan.missingSessions + plan.movedSessions;
  const single = (field) => {
    const values = new Set(cleanup.map(field));
    if (values.size !== 1) throw new Error('cleanup runs disagree on their counts');
    return [...values][0];
  };
  return {
    cursorsBefore: total,
    deletedSessions: total - single((row) => row.check.sessions),
    removedCursors: total - single((row) => row.check.cursorCount),
    retainedMovedSessions: single((row) => row.check.movedSessions),
    reportedPruned: single((row) => row.jobs[0].pruned),
    meanNs: {
      discovery: mean(instrumented.map((job) => job.discoverNs)),
      prune: mean(instrumented.map((job) => job.pruneNs)),
      listCursors: mean(instrumented.map((job) => job.stages.listCursorsNs)),
      metadataChecks: mean(instrumented.map((job) => job.stages.statNs)),
      sessionDeletes: mean(instrumented.map((job) => job.stages.deleteSessionNs)),
      cursorDeletes: mean(instrumented.map((job) => job.stages.deleteCursorNs)),
    },
    metadataCheckCalls: single((row) => (row.arm === 'instrumented' ? row.jobs[0].stages.statCalls : total)),
  };
}

export function summarizeBaseline(rows, plan) {
  const good = rows.filter((row) => row.kind === 'request' && row.ok);
  return {
    digests: assertParity(rows),
    cells: summarizeCells(rows),
    stages: Object.fromEntries(STAGE_WORKLOADS.map((name) => [name, { inRequest: stageBreakdown(rows, name), standalone: standaloneStages(rows, name) }])),
    cleanup: summarizeCleanup(rows, plan),
    probeOverhead: Object.fromEntries(BASELINE_WORKLOADS.map((name) => {
      const pairs = pairRows(rows.filter((row) => row.workload === name && row.phase === 'warm'), 'baseline', 'instrumented');
      const { relative: savings, relativeCi: [low, high] } = pairedSavings(pairs, 0.5);
      return [name, { pairs: pairs.length, medianRelative: -savings, ci95: [-high, -low] }];
    })),
    provider: {
      kind: 'synthetic, in process',
      externalCalls: good.reduce((total, row) => total + row.check.externalCalls, 0),
      batchesPerPrimaryRequest: good.find((row) => row.workload === 'primary-8m').check.providerBatches,
    },
  };
}

export async function measureBaseline({ scratch, plan, onRow }) {
  prepareScratch(scratch);
  const { manifest: fixtures, workloads } = await buildFixtures(scratch, plan);
  const rows = [];
  const add = (row) => {
    rows.push(row);
    onRow?.(row);
  };
  const cell = (workloadName, cellPlan) => runCell({
    arms: ['baseline', 'instrumented'], workloadName, workload: workloads[workloadName], scratch, plan: cellPlan, dimensions: 2,
    onRow: (row) => add({ kind: 'request', ...row }),
  });
  for (const name of BASELINE_WORKLOADS) await cell(name, plan);
  for (const name of HELD_OUT_WORKLOADS) await cell(name, { warmups: 0, warmPairs: 1, coldPairs: 0 });
  const client = startWorker('baseline', scratch);
  try {
    await client.ready;
    for (const name of STAGE_WORKLOADS) {
      const { samples } = await client.request('stages', { job: workloads[name].jobs[0], repeats: plan.stageRepeats });
      for (const [repeat, sample] of samples.entries()) add({ kind: 'stage', workload: name, repeat, ...sample });
    }
  } finally {
    await client.dispose();
  }
  return { fixtures, rows };
}

const listExperimentFiles = () => readdirSync(import.meta.dirname).filter((name) => name.endsWith('.mjs')).sort()
  .map((name) => relative(REPO_ROOT, join(import.meta.dirname, name)));

export function newManifest(scratch, runId, options) {
  const { type } = statfsSync(scratch);
  return collectManifest({
    repoRoot: REPO_ROOT, experimentFiles: listExperimentFiles(), runId, options,
    scratchFilesystem: FILESYSTEMS[type] ?? `0x${type.toString(16)}`,
  });
}

export const newRunId = (mode) => `${mode}-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`;

/** Write evidence once per run ID, below the scratch root, and copy it here when asked. */
export function writeEvidence({ runId, files, publish }) {
  const directory = join(managedScratchRoot(), 'blood-search-evidence', runId);
  mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (typeof content === 'string') assertNoMachinePaths(content);
    writeFileSync(join(directory, name), content, { flag: 'wx' });
    if (publish) copyFileSync(join(directory, name), join(import.meta.dirname, name));
  }
  return directory;
}

export function requireAdmission(env = process.env) {
  if (env.OVERDECK_GATE_ADMITTED !== '1') {
    throw new Error('this mode is heavy: run it through node scripts/gate-admitted.mjs chain:blood-search -- node --import tsx benchmarks/blood/search/run.mjs MODE');
  }
}

/** Create a scratch directory, run `work` in it and remove it afterwards. */
export async function withScratch(work) {
  const scratch = createScratch(managedScratchRoot());
  try {
    return await work(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function progressReporter() {
  const started = nowNs();
  let last;
  return (row) => {
    const label = `${row.workload} ${row.phase ?? row.kind}`;
    if (label !== last) process.stderr.write(`[${((nowNs() - started) / 1e9).toFixed(0)}s] ${label}\n`);
    last = label;
    if (row.ok === false) process.stderr.write(`  failed: ${row.arm} ${row.error}\n`);
  };
}

function finishManifest(manifest) {
  manifest.finishedAt = new Date().toISOString();
  manifest.machine.loadAverageAtEnd = loadavg();
}

async function baseline({ publish }) {
  requireAdmission();
  await withScratch(async (scratch) => {
    const runId = newRunId('baseline');
    const manifest = newManifest(scratch, runId, FULL_PLAN);
    const { fixtures, rows } = await measureBaseline({ scratch, plan: FULL_PLAN, onRow: progressReporter() });
    finishManifest(manifest);
    const packed = encodeRows(rows);
    const summary = { schema: 1, manifest, fixtures, rowsFile: describeRows('baseline.jsonl.gz', packed, rows), ...summarizeBaseline(rows, FULL_PLAN) };
    const directory = writeEvidence({ runId, publish, files: { 'baseline.jsonl.gz': packed, 'baseline.json': `${JSON.stringify(summary, null, 2)}\n` } });
    process.stderr.write(`evidence: ${directory}\n`);
  });
}

async function compare({ publish }) {
  const { measureCeiling, SENSITIVITY, SENSITIVITY_PAIRS, summarizeCeiling } = await import('./oracle.mjs');
  const { decisionFromEvidence } = await import('./control.mjs');
  const { preflight } = await import('./compare.mjs');
  requireAdmission();
  await withScratch(async (scratch) => {
    const runId = newRunId('ceiling');
    const manifest = newManifest(scratch, runId, { ...FULL_PLAN, sensitivity: SENSITIVITY, sensitivityPairs: SENSITIVITY_PAIRS });
    const { fixtures, rows } = await measureCeiling({ scratch, plan: FULL_PLAN, onRow: progressReporter() });
    finishManifest(manifest);
    const packed = encodeRows(rows);
    const summary = { schema: 1, manifest, fixtures, rowsFile: describeRows('ceiling.jsonl.gz', packed, rows), ...summarizeCeiling(rows) };
    const summaryText = `${JSON.stringify(summary, null, 2)}\n`;
    const decision = decisionFromEvidence({ summaryText, packedRows: packed });
    const directory = writeEvidence({ runId, publish, files: {
      'ceiling.jsonl.gz': packed, 'ceiling.json': summaryText, 'decision.json': `${JSON.stringify(decision, null, 2)}\n`,
    } });
    const entry = preflight(directory);
    process.stderr.write(`evidence: ${directory}\nnative arm ${entry.native} (${entry.status}): ${entry.reason}\n`);
  });
}

/** Light and offline: recompute every table and the verdict from the stored rows. */
async function verify() {
  const results = (await import('./report.mjs')).verify();
  process.stdout.write(`verified ${results.rowsFile.rows} rows; native extractor: ${results.verdict.nativeExtractor}: ${results.verdict.reason}\n`);
}

const MODES = { baseline, compare, verify };

async function main([mode, ...flags]) {
  if (!Object.hasOwn(MODES, mode ?? '')) throw new Error(`unsupported mode: ${mode ?? '(none)'}; expected one of ${Object.keys(MODES).join(', ')}`);
  const unknown = flags.filter((flag) => flag !== '--publish');
  if (unknown.length > 0) throw new Error(`unsupported option: ${unknown.join(' ')}`);
  await MODES[mode]({ publish: flags.includes('--publish') });
}

if (process.argv[1] === import.meta.filename) {
  // No top-level await: a mode imports modules that import this file, and they would wait for each other.
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`blood-search: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
