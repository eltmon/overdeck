/**
 * Merge the evidence, render the tables of docs/research/blood-search.md and
 * verify both (PAN-7964 WI-5).
 *
 *   node --import tsx benchmarks/blood/search/report.mjs            rebuilds results.* and the tables
 *   node --import tsx benchmarks/blood/search/run.mjs verify        checks them; needs no compiler or live data
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { preflight } from './compare.mjs';
import { sha256 } from './corpus.mjs';
import { decodeRows, describeRows, encodeRows, HELD_OUT_WORKLOADS } from './metrics.mjs';
import { SENSITIVITY, summarizeCeiling } from './oracle.mjs';
import { summarizeBaseline } from './run.mjs';

export const REPORT_PATH = join(import.meta.dirname, '../../../docs/research/blood-search.md');
const BEGIN = '<!-- generated tables: begin -->';
const END = '<!-- generated tables: end -->';
const RUNS = { baseline: ['baseline.json', 'baseline.jsonl.gz'], ceiling: ['ceiling.json', 'ceiling.jsonl.gz'] };
const MAIN_WORKLOADS = ['primary-8m', 'mixed-256k', 'append-256k', 'burst-4x8m'];
/** The only arms these runs measured. Any other label, a native one above all, is refused. */
const MEASURED_ARMS = { baseline: ['baseline', 'instrumented'], ceiling: ['baseline', 'driver', 'replay'] };
const LATENCIES_MS = [0, 10, 50, 100, 300];

const read = (directory, name) => {
  try {
    return readFileSync(join(directory, name));
  } catch {
    throw new Error(`missing evidence file: ${name}`);
  }
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (left, right) => JSON.stringify(plain(left)) === JSON.stringify(plain(right));

function loadRun(directory, name, summarize) {
  const [summaryName, rowsName] = RUNS[name];
  const { schema: _schema, manifest, fixtures, rowsFile, ...summary } = JSON.parse(read(directory, summaryName).toString('utf8'));
  const packed = read(directory, rowsName);
  if (sha256(packed) !== rowsFile.sha256) throw new Error(`${rowsName} does not match its recorded hash`);
  const rows = decodeRows(packed);
  if (rows.length !== rowsFile.rows) throw new Error(`${rowsName} holds ${rows.length} rows, expected ${rowsFile.rows}`);
  const unknown = rows.find((row) => row.kind === 'request' && !MEASURED_ARMS[name].includes(row.arm));
  if (unknown) throw new Error(`${rowsName} labels a row "${unknown.arm}", but no such arm was run`);
  if (!same(summarize(rows, manifest.options), summary)) throw new Error(`${summaryName} does not match its raw rows`);
  return { manifest, fixtures, rows, summary };
}

/** Quantile written apart from metrics.mjs, so one mistake cannot hide in both places. */
export function plainQuantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const position = q * (sorted.length - 1);
  const below = sorted[Math.floor(position)];
  return below + (sorted[Math.min(sorted.length - 1, Math.floor(position) + 1)] - below) * (position % 1);
}

function assertCells(name, { rows, summary, manifest }) {
  const { warmPairs, coldPairs } = manifest.options;
  for (const workload of MAIN_WORKLOADS) {
    const phases = summary.cells[workload];
    if (!phases?.warm || !phases.cold) throw new Error(`${name}: no measurements for ${workload}`);
    for (const [phase, minimum] of [['warm', warmPairs], ['cold', coldPairs]]) {
      for (const [arm, cell] of Object.entries(phases[phase])) {
        if (cell.samples < minimum) throw new Error(`${name}: ${workload} ${phase} ${arm} has ${cell.samples} samples, expected ${minimum}`);
        const durations = rows.filter((row) => row.kind === 'request' && row.workload === workload && row.phase === phase && row.arm === arm && row.ok).map((row) => row.durationNs);
        for (const [q, stored] of [[0.5, cell.medianNs], [0.95, cell.p95Ns]]) {
          if (Math.abs(plainQuantile(durations, q) - stored) > 1) throw new Error(`${name}: ${workload} ${phase} ${arm} quantile ${q} does not match its rows`);
        }
      }
    }
  }
}

/** What free extraction would save if each embedding batch took a real network round trip. Arithmetic, not a measurement. */
export function latencyDilution(baselineMedianNs, savedNs, batches) {
  return LATENCIES_MS.map((batchLatencyMs) => ({ batchLatencyMs, relativeSaving: savedNs / (baselineMedianNs + batches * batchLatencyMs * 1e6) }));
}

/** Build the merged result from evidence in `directory`. Throws on missing or inconsistent data. */
export function buildResults(directory = import.meta.dirname) {
  const baseline = loadRun(directory, 'baseline', summarizeBaseline);
  const ceiling = loadRun(directory, 'ceiling', summarizeCeiling);
  if (!same(baseline.manifest.sourceSha256, ceiling.manifest.sourceSha256)) throw new Error('the two runs measured different product sources');
  for (const [workload, digest] of Object.entries(ceiling.summary.digests)) {
    if ((baseline.summary.digests[workload] ?? digest) !== digest) throw new Error(`the two runs stored different data for ${workload}`);
  }
  for (const workload of HELD_OUT_WORKLOADS) {
    if (!ceiling.summary.digests[workload]) throw new Error(`no held-out parity for ${workload}`);
  }
  assertCells('baseline', baseline);
  assertCells('ceiling', ceiling);
  const native = preflight(directory);
  if (native.status !== 'rejected') throw new Error(`the native entry is not a measured refusal: ${native.status}: ${native.reason}`);

  const rows = [baseline, ceiling].flatMap((run) => run.rows.map((row) => ({ runId: run.manifest.runId, ...row })));
  const requests = rows.filter((row) => row.kind === 'request');
  const packed = encodeRows(rows);
  const { savings, copiedLoop, decision, cells } = ceiling.summary;
  const batches = baseline.summary.provider.batchesPerPrimaryRequest;
  const results = {
    schema: 1,
    verdict: { nativeExtractor: decision.proceed ? 'go' : 'no-go', reason: native.reason },
    runs: [baseline, ceiling].map(({ manifest, fixtures }) => ({ manifest, fixtures })),
    rowsFile: describeRows('results.jsonl.gz', packed, rows),
    totals: {
      requests: requests.length,
      warmupsExcluded: requests.filter((row) => row.phase === 'warmup').length,
      failures: requests.filter((row) => !row.ok).length,
      timeouts: requests.filter((row) => row.timeout).length,
      externalCalls: requests.reduce((total, row) => total + (row.check?.externalCalls ?? 0), 0),
    },
    arms: {
      baseline: 'unmodified indexConversationFile',
      instrumented: 'the same function with timed database and provider handles',
      driver: 'a copy of its batch loop with the product extraction; checks the copy is fair',
      replay: 'the copied loop with chunks already in memory; the free-extraction ceiling',
      optimizedTypeScript: 'not run: the ceiling already rules out the required saving',
      blood: `not run: ${native.reason}`,
    },
    comparison: Object.fromEntries(MAIN_WORKLOADS.map((name) => [name, { cells: cells[name], replaySaving: savings[name] }])),
    copiedLoop,
    sensitivity: Object.fromEntries(Object.keys(SENSITIVITY).map((name) => [name, { cells: cells[name], replaySaving: savings[name] }])),
    stages: baseline.summary.stages,
    probeOverhead: baseline.summary.probeOverhead,
    cleanup: { ...baseline.summary.cleanup, cells: baseline.summary.cells['cleanup-1000'] },
    embeddingLatency: {
      kind: 'arithmetic on the measured medians, not a measurement',
      batches,
      points: latencyDilution(cells['primary-8m'].warm.baseline.medianNs, savings['primary-8m'].p50.absolute, batches),
    },
    native,
  };
  return { results: plain(results), packed };
}

const ms = (ns) => (ns / 1e6).toFixed(ns < 1e6 ? 2 : 1);
const mib = (bytes) => (bytes / 1048576).toFixed(0);
const pct = (value) => `${(value * 100).toFixed(1)}%`;
const interval = ({ relative, relativeCi: [low, high] }) => `${pct(relative)} (${pct(low)} to ${pct(high)})`;
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

export function renderTables(results) {
  const comparison = Object.entries(results.comparison);
  const warmRow = ([name, { cells: { warm: { baseline, replay } }, replaySaving }]) => [
    name, `${replaySaving.pairs}`, `${ms(baseline.medianNs)} / ${ms(replay.medianNs)}`, `${ms(baseline.p95Ns)} / ${ms(replay.p95Ns)}`,
    ms(replaySaving.p50.absolute), interval(replaySaving.p50), interval(replaySaving.p95),
  ];
  const warmHead = ['Workload', 'Pairs', 'p50 ms, product / free', 'p95 ms, product / free', 'p50 saved, ms', 'p50 saving (95% interval)', 'p95 saving (95% interval)'];
  const range = (cell) => `${ms(cell.medianNs)} (${ms(cell.minNs)} to ${ms(cell.maxNs)})`;
  const stageNames = {
    toWorkerNs: 'Queue and transfer to the worker', cursorLookupNs: 'Cursor lookup', embedNs: 'Synthetic embedding', chunkWritesNs: 'Chunk and full-text writes',
    vectorWritesNs: 'Vector writes (2 dimensions)', cursorWritesNs: 'Cursor writes', commitAndLoopNs: 'Begin, commit and batch loop', searchNs: 'First search',
    unattributedIndexNs: 'Other index time, includes read and extraction', toParentNs: 'Serialization and transfer back', workerGlueNs: 'Other worker time', requestNs: '**Whole request**',
  };
  const stageWorkloads = Object.keys(results.stages);
  const { cleanup } = results;
  return [
    '### Free extraction against the product, warm', table(warmHead, comparison.map(warmRow)),
    '### Cold start, median and range in ms', table(['Workload', 'Product', 'Free extraction'], comparison.map(([name, { cells: { cold } }]) => [name, range(cold.baseline), range(cold.replay)])),
    '### Resources, warm', table(
      ['Workload', 'CPU user + system ms, product / free', 'MiB/s, product / free', 'Peak RSS MiB, product / free'],
      comparison.map(([name, { cells: { warm: { baseline, replay } } }]) => [
        name, ...[
          (cell) => ((cell.cpuUserMedianUs + cell.cpuSystemMedianUs) / 1000).toFixed(1),
          (cell) => cell.throughputMiBPerSecond.toFixed(1),
          (cell) => mib(cell.peakCombinedRssBytes),
        ].map((field) => `${field(baseline)} / ${field(replay)}`),
      ]),
    ),
    '### Where a request spends its time, mean ms of the instrumented runs', table(
      ['Stage', ...stageWorkloads],
      Object.entries(stageNames).map(([field, label]) => [label, ...stageWorkloads.map((name) => {
        const { inRequest } = results.stages[name];
        return field === 'requestNs' ? ms(inRequest[field]) : `${ms(inRequest[field])} (${pct(inRequest[field] / inRequest.requestNs)})`;
      })]),
    ),
    '### Extraction steps run alone, mean ms', table(
      ['Step', ...stageWorkloads],
      Object.entries({ rawReadNs: 'Read the bytes', lineSplitNs: 'Read and split lines', lastOffsetScanNs: 'Find the last complete line', chunkCpuNs: 'Chunk lines already in memory', chunkStreamNs: 'Whole chunk stream' })
        .map(([field, label]) => [label, ...stageWorkloads.map((name) => ms(results.stages[name].standalone[field].mean))]),
    ),
    '### Stale-session cleanup, 1000 cursors', table(['Measure', 'Value'], [
      ['Deleted sessions', cleanup.deletedSessions], ['Removed cursors', cleanup.removedCursors], ['Moved sessions kept', cleanup.retainedMovedSessions],
      ['Request p50 / p95, ms', `${ms(cleanup.cells.warm.baseline.medianNs)} / ${ms(cleanup.cells.warm.baseline.p95Ns)}`],
      ['File discovery, mean ms', ms(cleanup.meanNs.discovery)], [`Metadata checks (${cleanup.metadataCheckCalls}), mean ms`, ms(cleanup.meanNs.metadataChecks)],
      ['Session deletes, mean ms', ms(cleanup.meanNs.sessionDeletes)], ['Cursor deletes, mean ms', ms(cleanup.meanNs.cursorDeletes)],
    ]),
    '### Sensitivity cases, not used for the decision', table(warmHead, Object.entries(results.sensitivity).map(warmRow)),
    '### Checks on the method, warm p50', table(['Workload', 'Probe overhead (95% interval)', 'Copied loop against product (95% interval)'], ['primary-8m', 'mixed-256k', 'append-256k'].map((name) => {
      const probe = results.probeOverhead[name];
      const { relative, relativeCi: [low, high] } = results.copiedLoop[name].p50;
      return [name, `${pct(probe.medianRelative)} (${pct(probe.ci95[0])} to ${pct(probe.ci95[1])})`, `${pct(-relative)} (${pct(-high)} to ${pct(-low)})`];
    })),
    `### Free extraction with real embedding latency, calculated for ${results.embeddingLatency.batches} batches`, table(
      ['Latency per batch, ms', 'p50 saving'], results.embeddingLatency.points.map((point) => [point.batchLatencyMs, pct(point.relativeSaving)]),
    ),
  ].join('\n\n');
}

export function replaceTables(report, tables) {
  const [start, end] = [report.indexOf(BEGIN), report.indexOf(END)];
  if (start < 0 || end < start) throw new Error('the report has no generated-table markers');
  return `${report.slice(0, start + BEGIN.length)}\n\n${tables}\n\n${report.slice(end)}`;
}

/** Recompute everything from raw rows and compare it with what is stored. */
export function verify({ directory = import.meta.dirname, reportPath = REPORT_PATH } = {}) {
  const { results, packed } = buildResults(directory);
  if (sha256(read(directory, 'results.jsonl.gz')) !== sha256(packed)) throw new Error('results.jsonl.gz does not match the rows of the two runs');
  if (!same(JSON.parse(read(directory, 'results.json').toString('utf8')), results)) throw new Error('results.json does not match the raw rows');
  const report = readFileSync(reportPath, 'utf8');
  if (replaceTables(report, renderTables(results)) !== report) throw new Error('the report tables do not match the raw rows');
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { results, packed } = buildResults();
  writeFileSync(join(import.meta.dirname, 'results.jsonl.gz'), packed);
  writeFileSync(join(import.meta.dirname, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  writeFileSync(REPORT_PATH, replaceTables(readFileSync(REPORT_PATH, 'utf8'), renderTables(results)));
  process.stdout.write(`${results.verdict.nativeExtractor}: ${results.verdict.reason}\n`);
}
