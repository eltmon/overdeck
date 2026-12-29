/** PAN-7963: the published tables and the verdict follow from the stored rows, and damaged evidence is refused. No compiler, no measuring. */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { createScratch, PRIMARY_CELL } from './fixtures.mjs';
import { writeEvidence } from './metrics.mjs';
import { checkEvidence, checkReport, fillReport, loadEvidence, tablesOf, verify } from './report.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPORT = fileURLToPath(new URL('../../../docs/research/blood-activity.md', import.meta.url));
const evidence = loadEvidence();
const { manifest, rows } = evidence.results;
const decision = checkEvidence(evidence);
const tables = tablesOf(evidence, decision);
let scratch;
before(() => { scratch = createScratch(); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });

/** The evidence with other rows or another manifest, as if it had been stored so. */
const altered = ({ change = (row) => row, manifest: fields = {} }) => ({ baseline: evidence.baseline, results: { manifest: { ...manifest, ...fields }, rows: rows.map(change).filter(Boolean) } });
const isPrimary = (row) => row.cell === PRIMARY_CELL && row.phase === 'warm' && row.arm === 'blood' && row.block === 7;

test('verify recomputes every published table and the verdict', () => {
  assert.match(verify(), new RegExp(`^verified ${manifest.runId}: \\d+ samples, \\d+ failed, \\d+ tables; verdict ${manifest.verdict}`));
});

test('a raw file that is not the recorded one is refused', () => {
  const folder = join(scratch, 'digest');
  mkdirSync(folder);
  for (const name of ['baseline.json', 'baseline.jsonl.gz', 'results.json']) copyFileSync(join(HERE, name), join(folder, name));
  const raw = readFileSync(join(HERE, 'results.jsonl.gz'));
  raw[raw.length - 20] ^= 1;
  writeFileSync(join(folder, 'results.jsonl.gz'), raw);
  assert.throws(() => verify({ folder }), /does not have the recorded SHA-256/);
});

test('evidence stored again without one sample is refused, although its hash fits', () => {
  const folder = join(scratch, 'missing');
  mkdirSync(folder);
  for (const name of ['baseline.json', 'baseline.jsonl.gz']) copyFileSync(join(HERE, name), join(folder, name));
  writeEvidence(folder, 'results', manifest, rows.filter((row) => !isPrimary(row)));
  assert.throws(() => verify({ folder }), /claude-32m-mixed blood warm attempt \d has \d+ samples, not \d+/);
});

test('changed results, times and verdicts are refused', () => {
  for (const [input, message] of [
    [{ change: (row) => (row.phase === 'result' && row.cell === PRIMARY_CELL ? { ...row, activity: [0, ...row.activity.slice(1)] } : row) }, /result of claude-32m-mixed .* missing or changed/],
    [{ change: (row) => (isPrimary(row) ? { ...row, jobs: row.jobs.map((job) => ({ ...job, digest: '0' })) } : row) }, /has another result but counts as good/],
    [{ change: (row) => (isPrimary(row) ? { ...row, ms: row.ms / 2 } : row) }, /does not end with its last job/],
    [{ change: (row) => (isPrimary(row) ? { ...row, runId: 'other' } : row) }, /rows of another run/],
    [{ change: (row) => (row.phase === 'warm' && row.arm === 'current' ? { ...row, cpuMs: row.cpuMs + 1 } : row) }, /summary does not follow/],
    [{ manifest: { faults: manifest.faults.slice(1) } }, /fault check is missing/],
    [{ manifest: { answers: { ...manifest.answers, blood: manifest.answers.blood.slice(1) } } }, /answers of blood were not all checked/],
    [{ manifest: { verdict: 'other' } }, /the rows give the verdict/],
  ]) assert.throws(() => checkEvidence(altered(input)), message);
});

test('a table or a verdict that was edited by hand is refused', () => {
  const text = readFileSync(REPORT, 'utf8');
  assert.equal(fillReport(text, tables), text);
  assert.throws(() => checkReport(text.replace(tables.primary, tables.primary.replace(/\d/, 'x')), tables, decision.verdict), /table primary/);
  assert.throws(() => checkReport(text, tables, 'other'), /does not state the verdict/);
});

test('the report shows savings against both controls, the burst, errors and memory', () => {
  for (const versus of ['Current reader', 'TypeScript control']) {
    for (const load of ['one job', 'four jobs']) assert.match(tables.savings, new RegExp(`\\| ${PRIMARY_CELL} \\| ${load} \\| ${versus} \\|`));
  }
  for (const line of ['Four jobs, p95 ms', 'Failed samples', 'Peak memory of all processes']) assert.ok(tables.primary.includes(line));
});

test('the evidence names no machine path', () => {
  const text = readFileSync(join(HERE, 'results.json'), 'utf8') + gunzipSync(readFileSync(join(HERE, 'results.jsonl.gz'))).toString('utf8') + readFileSync(REPORT, 'utf8');
  assert.doesNotMatch(text, /\/home\/|\/root\/|\/Users\/|\.overdeck\/tmp/);
});
