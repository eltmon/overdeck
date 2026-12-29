/** PAN-7963: the stored TypeScript baseline is complete, reproducible and safe to publish; the instrument reports failures. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { assertInside, CELLS, createScratch, HELD_OUT_SEED, managedScratchRoot, SEED, writeFixture } from './fixtures.mjs';
import { ArmHost, BURST, CURRENT_ARM, measureCell, pairedBootstrap, PLAN, quantile, readEvidence, saving, sha256, storedRows, summarize, writeEvidence } from './metrics.mjs';
import { describeCorpus, identityOf, prepareCorpus } from './run.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const { manifest, rows } = readEvidence(HERE, 'baseline');
let scratch;
before(() => { scratch = createScratch(); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });

const moduleOf = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

test('the baseline holds hashes, ordered results and every timing for both harnesses', () => {
  assert.deepEqual(new Set(manifest.cells.map((cell) => cell.kind)), new Set(['claude', 'codex']));
  assert.deepEqual(manifest.cells.map((cell) => cell.id), CELLS.map((cell) => cell.id));
  for (const cell of [...manifest.cells, ...manifest.heldOutCells]) {
    assert.equal(cell.files.reduce((sum, file) => sum + file.bytes, 0), CELLS.find(({ id }) => id === cell.id).bytes);
    for (const file of cell.files) assert.match(file.sha256, /^[0-9a-f]{64}$/);
    const stored = rows.find((row) => row.phase === 'result' && row.cell === cell.id && row.seed === cell.seed);
    assert.equal(sha256(JSON.stringify(stored.activity)), cell.result.digest);
    assert.equal(stored.activity[2].length, cell.result.intervals.model);
  }
  for (const { id } of manifest.cells) {
    const count = (phase) => rows.filter((row) => row.cell === id && row.arm === 'current' && row.phase === phase && row.ok).length;
    assert.equal(count('warm'), PLAN.warmPairs);
    assert.equal(count('cold'), PLAN.coldPairs);
    assert.equal(count('burst'), PLAN.bursts);
    assert.equal(count('probe'), PLAN.probes);
  }
  assert.deepEqual(manifest.code.readerChangedSinceBaseline, []);
  assert.ok(rows.every((row) => row.phase === 'result' || row.runId === manifest.runId));
  assert.deepEqual(summarize(rows.filter((row) => row.phase !== 'result'), manifest.cells), manifest.summary);
});

test('an independent run with the same seeds gives every input and result digest again', async () => {
  const cells = describeCorpus(await prepareCorpus(scratch, SEED));
  const heldOutCells = describeCorpus(await prepareCorpus(scratch, HELD_OUT_SEED));
  assert.deepEqual(identityOf({ cells, heldOutCells }), identityOf(manifest));
  assert.equal(manifest.reproduction.length, CELLS.length * 2);
  assert.ok(manifest.reproduction.every((check) => check.inputsMatch && check.resultMatches));
});

test('a burst records the wait of each of its four jobs and the last completion', () => {
  const bursts = rows.filter((row) => row.phase === 'burst');
  assert.ok(bursts.length > 0);
  for (const { jobs, ms } of bursts) {
    assert.equal(jobs.length, BURST);
    assert.equal(ms, Math.max(...jobs.map((job) => job.ms)));
    for (let index = 1; index < BURST; index += 1) assert.ok(jobs[index].waitMs > jobs[index - 1].waitMs);
  }
});

test('instrumented runs read the whole cell, subagents included', () => {
  for (const cell of manifest.cells) {
    const probe = rows.find((row) => row.phase === 'probe' && row.cell === cell.id);
    assert.equal(probe.jobs[0].stages.bytesRead, cell.bytes);
  }
});

test('the evidence names no machine path', () => {
  const text = readFileSync(join(HERE, 'baseline.json'), 'utf8') + gunzipSync(readFileSync(join(HERE, 'baseline.jsonl.gz'))).toString('utf8');
  assert.doesNotMatch(text, /\/home\/|\/tmp\/|\/Users\//);
});

test('the current arm is measured without a compiler, and a wrong answer is a failed sample', async () => {
  const [cell] = await prepareCorpus(scratch, 1, [CELLS[0]]);
  const plan = { warmups: 1, warmPairs: 2, coldPairs: 1, bursts: 1, probes: 1 };
  const wrong = { name: 'wrong', module: moduleOf('export const createArm = () => ({ run: async () => null })') };
  const found = [];
  await measureCell({ cell: cell.id, query: cell.query, expected: cell.digest, arms: [CURRENT_ARM, wrong], plan, scratch, seed: 1, record: (row) => found.push(row) });
  const current = found.filter((row) => row.arm === 'current');
  assert.deepEqual(new Set(current.map((row) => row.phase)), new Set(['prime', 'cold', 'warmup', 'warm', 'burst', 'probe', 'probe-control']));
  assert.ok(current.every((row) => row.ok && row.memory.peakRss > 0 && row.cpuMs > 0));
  assert.ok(found.filter((row) => row.arm === 'wrong').every((row) => !row.ok && row.error === 'wrong result'));
  const summary = summarize(storedRows(found), [cell]);
  assert.equal(summary.find((line) => line.arm === 'wrong' && line.phase === 'warm').failures, 2);
});

test('an arm that hangs or dies is a failed sample and leaves no process', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const hanging = new ArmHost({ name: 'hangs', module: moduleOf('export const createArm = () => ({ run: () => new Promise(() => {}) })') }, scratch);
    const pending = hanging.batch([{}]);
    mock.timers.tick(60_000);
    const row = await pending;
    assert.equal(row.ok, false);
    assert.equal(row.error, 'timeout');
    await hanging.exited;
  } finally {
    mock.timers.reset();
  }
  const dying = new ArmHost({ name: 'dies', module: moduleOf('export const createArm = () => ({ run: () => process.kill(process.pid, "SIGKILL") })') }, scratch);
  assert.match((await dying.batch([{}])).error, /host exited/);
  await dying.close();
});

test('stored evidence is never overwritten and a changed raw file is refused', () => {
  const folder = join(scratch, 'home');
  writeEvidence(folder, 'sample', {}, [{ a: 1 }]);
  assert.throws(() => writeEvidence(folder, 'sample', {}, [{ a: 2 }]), { code: 'EEXIST' });
  copyFileSync(join(HERE, 'baseline.jsonl.gz'), join(folder, 'sample.jsonl.gz'));
  assert.throws(() => readEvidence(folder, 'sample'), /SHA-256/);
});

test('only paths inside the managed scratch root are written', () => {
  assert.throws(() => assertInside(managedScratchRoot(), '/etc/x'), /outside/);
  assert.throws(() => assertInside(scratch, `${scratch}/../x`), /outside/);
  assert.throws(() => assertInside(scratch, scratch), /outside/);
  assert.throws(() => assertInside(scratch, 'relative'), /outside/);
  symlinkSync('/etc', join(scratch, 'link'));
  assert.throws(() => writeFixture(scratch, 'link/x', ''), /symlink/);
  writeFileSync(join(scratch, 'once'), '');
  assert.throws(() => writeFixture(scratch, 'once', ''), { code: 'EEXIST' });
});

test('an unknown mode and a heavy mode without admission exit without running', () => {
  const run = (mode, env) => spawnSync(process.execPath, ['--import', 'tsx', join(HERE, 'run.mjs'), mode], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8' });
  const unknown = run('fast', { OVERDECK_GATE_ADMITTED: '1' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unsupported mode "fast"; use one of: baseline, compare, verify/);
  const unadmitted = run('compare', {});
  assert.equal(unadmitted.status, 2);
  assert.match(unadmitted.stderr, /gate-admitted/);
});

test('quantiles and the paired bootstrap are exact and repeatable', () => {
  assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
  assert.equal(quantile([], 0.5), null);
  const control = Array.from({ length: 50 }, (_, index) => 100 + index);
  const half = control.map((value) => value / 2);
  const first = pairedBootstrap(control, half, saving(0.95), { resamples: 500 });
  assert.deepEqual(first, pairedBootstrap(control, half, saving(0.95), { resamples: 500 }));
  assert.ok(Math.abs(first.low - 0.5) < 1e-9 && Math.abs(first.high - 0.5) < 1e-9);
  assert.throws(() => pairedBootstrap([1], [1, 2], saving(0.95)), /complete pairs/);
});
