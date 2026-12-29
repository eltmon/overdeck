import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { sha256 } from './corpus.mjs';
import { assertNoMachinePaths, decodeRows, encodeRows, quantile } from './metrics.mjs';
import { latencyDilution, plainQuantile, REPORT_PATH, verify } from './report.mjs';

const root = mkdtempSync(join(tmpdir(), 'blood-report-check-'));
after(() => rmSync(root, { recursive: true, force: true }));
const FILES = ['baseline.json', 'baseline.jsonl.gz', 'ceiling.json', 'ceiling.jsonl.gz', 'decision.json', 'results.json', 'results.jsonl.gz'];

/** A copy of the published evidence with one part changed. */
function altered(change) {
  const directory = mkdtempSync(join(root, 'evidence-'));
  for (const name of FILES) copyFileSync(join(import.meta.dirname, name), join(directory, name));
  const reportPath = join(directory, 'report.md');
  copyFileSync(REPORT_PATH, reportPath);
  change?.({ path: (name) => join(directory, name), reportPath });
  return { directory, reportPath };
}

const editJson = (path, edit) => {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
};

describe('report verification', () => {
  it('accepts the published evidence and reports the measured stop', () => {
    const results = verify(altered());
    assert.equal(results.verdict.nativeExtractor, 'no-go');
    assert.match(results.arms.blood, /^not run/);
    assert.match(results.arms.optimizedTypeScript, /^not run/);
    assert.equal(results.totals.externalCalls, 0);
    assert.equal(results.cleanup.deletedSessions, 90);
  });

  it('refuses a missing file, naming it', () => {
    for (const name of ['baseline.jsonl.gz', 'ceiling.json', 'results.json', 'results.jsonl.gz']) {
      assert.throws(() => verify(altered(({ path }) => rmSync(path(name)))), new RegExp(`missing evidence file: ${name.replaceAll('.', '\\.')}`));
    }
  });

  it('refuses a changed number in the results, the tables or a run summary', () => {
    assert.throws(() => verify(altered(({ path }) => editJson(path('results.json'), (value) => { value.verdict.nativeExtractor = 'go'; }))), /results\.json does not match/);
    assert.throws(() => verify(altered(({ path }) => editJson(path('baseline.json'), (value) => { value.cells['primary-8m'].warm.baseline.p95Ns += 1; }))), /baseline\.json does not match its raw rows/);
    assert.throws(() => verify(altered(({ reportPath }) => writeFileSync(reportPath, readFileSync(reportPath, 'utf8').replace('| primary-8m | 50 |', '| primary-8m | 51 |')))), /tables do not match/);
  });

  it('refuses dropped rows, even when the recorded hash is updated', () => {
    const drop = (updateHash) => altered(({ path }) => {
      const packed = encodeRows(decodeRows(readFileSync(path('ceiling.jsonl.gz'))).slice(1));
      writeFileSync(path('ceiling.jsonl.gz'), packed);
      if (updateHash) editJson(path('ceiling.json'), (value) => { value.rowsFile.sha256 = sha256(packed); });
    });
    assert.throws(() => verify(drop(false)), /recorded hash/);
    assert.throws(() => verify(drop(true)), /holds \d+ rows, expected/);
  });

  it('refuses a replay labelled as a native run', () => {
    const relabelled = altered(({ path }) => {
      const packed = encodeRows(decodeRows(readFileSync(path('ceiling.jsonl.gz'))).map((row) => (row.arm === 'replay' ? { ...row, arm: 'blood' } : row)));
      writeFileSync(path('ceiling.jsonl.gz'), packed);
      editJson(path('ceiling.json'), (value) => { value.rowsFile.sha256 = sha256(packed); });
    });
    assert.throws(() => verify(relabelled), /labels a row "blood", but no such arm was run/);
    const claimed = altered(({ path }) => editJson(path('results.json'), (value) => { value.arms.blood = value.arms.replay; }));
    assert.throws(() => verify(claimed), /results\.json does not match/);
  });

  it('quotes the verdict and totals of the results in its prose', () => {
    const results = JSON.parse(readFileSync(join(import.meta.dirname, 'results.json'), 'utf8'));
    const report = readFileSync(REPORT_PATH, 'utf8');
    const { p95 } = results.comparison['primary-8m'].replaySaving;
    const percent = (value) => `${(value * 100).toFixed(1)}%`;
    assert.ok(report.includes(`save ${percent(p95.relative)} of the p95 on the primary case, an 8 MiB transcript (95% interval ${percent(p95.relativeCi[0])} to ${percent(p95.relativeCi[1])})`));
    assert.ok(report.includes(`The ${results.totals.requests.toLocaleString('en-US')} requests had no failure`));
    assert.equal(results.totals.failures, 0);
    for (const { manifest } of results.runs) assert.ok(report.includes(manifest.runId));
  });

  it('stores no machine path and no transcript text', () => {
    for (const name of FILES.filter((file) => file.endsWith('.json'))) assertNoMachinePaths(readFileSync(join(import.meta.dirname, name), 'utf8'));
    assertNoMachinePaths(readFileSync(REPORT_PATH, 'utf8'));
    for (const row of decodeRows(readFileSync(join(import.meta.dirname, 'results.jsonl.gz')))) assert.equal('text' in row || 'hits' in row, false);
  });
});

describe('report arithmetic', () => {
  it('computes quantiles in two independent ways', () => {
    const values = [9, 1, 7, 3, 5, 8];
    for (const q of [0, 0.25, 0.5, 0.95, 1]) assert.ok(Math.abs(plainQuantile(values, q) - quantile(values, q)) < 1e-9);
  });

  it('shrinks the saving as each batch takes longer', () => {
    const points = latencyDilution(600e6, 150e6, 50);
    assert.equal(points[0].relativeSaving, 0.25);
    assert.equal(points.find((point) => point.batchLatencyMs === 10).relativeSaving, 150 / 1100);
  });
});
