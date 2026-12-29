import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it, mock } from 'node:test';

import {
  assertInside, buildTranscript, createScratch, HELD_OUT_SEED, KIB, MIX, PRIMARY_SEED, sentinelFor, sha256, writeFixture,
} from './corpus.mjs';
import { buildFixtures, FULL_PLAN, prepareScratch, RequestTimeout, runCell, workerEnv, WorkerClient } from './harness.mjs';
import { assertNoMachinePaths, assertParity, decodeRows, encodeRows, pairedSavings, pairRows, quantile, summarizeArm } from './metrics.mjs';
import { measureBaseline, requireAdmission, summarizeBaseline } from './run.mjs';

const root = mkdtempSync(join(tmpdir(), 'blood-search-check-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SMALL_PLAN = {
  ...FULL_PLAN, mixedBytes: 32 * KIB, primaryBytes: 96 * KIB, appendBytes: 16 * KIB,
  warmups: 1, warmPairs: 2, coldPairs: 0, stageRepeats: 2, liveSessions: 18, missingSessions: 5, movedSessions: 2,
};

describe('statistics', () => {
  it('interpolates quantiles', () => {
    assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
    assert.equal(quantile([5], 0.95), 5);
    assert.throws(() => quantile([], 0.5));
  });

  it('gives a repeatable paired interval around a known saving', () => {
    const pairs = Array.from({ length: 50 }, (_, index) => ({ control: 100 + index, challenger: (100 + index) * 0.6 }));
    const first = pairedSavings(pairs, 0.95, { resamples: 500 });
    assert.ok(Math.abs(first.relative - 0.4) < 1e-9);
    assert.ok(first.relativeCi[0] > 0.399 && first.relativeCi[1] < 0.401);
    assert.deepEqual(first, pairedSavings(pairs, 0.95, { resamples: 500 }));
  });

  it('drops a pair when either arm failed and still counts the failure', () => {
    const row = (arm, block, extra = {}) => ({ arm, block, ok: true, durationNs: 10, ...extra });
    const rows = [row('a', 0), row('b', 0, { durationNs: 5 }), row('a', 1), row('b', 1, { ok: false, timeout: true })];
    assert.deepEqual(pairRows(rows, 'a', 'b'), [{ control: 10, challenger: 5 }]);
    const summary = summarizeArm([rows[3]]);
    assert.equal(summary.failures, 1);
    assert.equal(summary.timeouts, 1);
    assert.equal(summary.medianNs, undefined);
  });
});

describe('fixtures', () => {
  it('repeats a transcript from its seed and keeps the seeds apart', () => {
    const build = (seed) => buildTranscript({ seed, bytes: 256 * KIB, sentinel: sentinelFor(seed, 'x') });
    const first = build(PRIMARY_SEED);
    assert.equal(sha256(first.buffer), sha256(build(PRIMARY_SEED).buffer));
    assert.notEqual(sha256(first.buffer), sha256(build(HELD_OUT_SEED).buffer));
    const lines = first.buffer.toString('utf8').trimEnd().split('\n');
    assert.equal(lines.length, first.records);
    assert.equal(lines.filter((line) => line.includes(sentinelFor(PRIMARY_SEED, 'x'))).length, 1);
    assert.ok(lines.at(-1).includes(sentinelFor(PRIMARY_SEED, 'x')));
    assert.deepEqual(Object.keys(first.bytesByKind).filter((kind) => first.bytesByKind[kind] === 0), []);
    assert.ok(Math.abs(Object.values(MIX).reduce((total, share) => total + share, 0) - 1) < 1e-9);
  });

  it('refuses paths outside the scratch directory, symlinks and existing files', () => {
    const managed = join(root, 'managed');
    mkdirSync(managed);
    const scratch = createScratch(managed, managed);
    assert.throws(() => createScratch(root, managed), /outside/);
    assert.throws(() => assertInside(scratch, join(scratch, '../escape')), /outside/);
    symlinkSync(root, join(scratch, 'link'));
    assert.throws(() => writeFixture(scratch, join(scratch, 'link/file'), Buffer.from('x')), /symlink/);
    assert.throws(() => createScratch(join(scratch, 'link'), managed), /symlink/);
    writeFixture(scratch, join(scratch, 'file'), Buffer.from('x'));
    assert.throws(() => writeFixture(scratch, join(scratch, 'file'), Buffer.from('y')), /EEXIST/);
  });
});

describe('guards', () => {
  it('passes no inherited variable except PATH to a worker', () => {
    process.env.BLOOD_SEARCH_FAKE_CREDENTIAL = 'x';
    const env = workerEnv(root);
    delete process.env.BLOOD_SEARCH_FAKE_CREDENTIAL;
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'OVERDECK_HOME', 'PATH', 'TMPDIR', 'TZ']);
    assert.ok(env.HOME.startsWith(root));
  });

  it('refuses a heavy mode without gate admission', () => {
    assert.throws(() => requireAdmission({}), /gate-admitted/);
    requireAdmission({ OVERDECK_GATE_ADMITTED: '1' });
  });

  it('loads each mode as a real process and names an unsupported one', async () => {
    const { OVERDECK_GATE_ADMITTED: _admitted, ...env } = process.env;
    const run = (mode) => new Promise((resolve) => {
      execFile(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'run.mjs'), mode], { env }, (error, _stdout, stderr) => resolve({ status: error?.code, stderr }));
    });
    const [unknown, baseline, compare] = await Promise.all(['nope', 'baseline', 'compare'].map(run));
    assert.deepEqual([unknown.status, baseline.status, compare.status], [2, 2, 2]);
    assert.match(unknown.stderr, /unsupported mode: nope/);
    assert.match(baseline.stderr, /gate-admitted/);
    assert.match(compare.stderr, /gate-admitted/);
  });

  it('refuses to store a machine path', () => {
    assert.throws(() => encodeRows([{ error: 'open /home/someone/file' }]), /machine path/);
    assertNoMachinePaths('src/lib/conversation-search/chunker.ts');
    assert.deepEqual(decodeRows(encodeRows([{ a: 1 }, { b: 2 }])), [{ a: 1 }, { b: 2 }]);
  });
});

describe('worker client', () => {
  function fakeChild() {
    const child = new EventEmitter();
    Object.assign(child, { pid: process.pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), signals: [] });
    child.kill = (signal) => { child.signals.push(signal); };
    return child;
  }

  it('kills the worker at the deadline and refuses later requests', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const child = fakeChild();
      const client = new WorkerClient(child);
      child.stdout.write('{"ready":true}\n');
      await client.ready;
      const request = client.request('index', {}, 60_000);
      mock.timers.tick(60_000);
      await assert.rejects(request, RequestTimeout);
      assert.deepEqual(child.signals, ['SIGKILL']);
      await assert.rejects(client.request('index'), RequestTimeout);
    } finally {
      mock.timers.reset();
    }
  });

  it('reports a crash and a malformed reply as failures', async () => {
    for (const [breakIt, expected] of [
      [(child) => child.emit('close', 1, null), /worker exited \(1\)/],
      [(child) => child.stdout.write('not json\n'), /malformed reply/],
    ]) {
      const child = fakeChild();
      const client = new WorkerClient(child);
      child.stdout.write('{"ready":true}\n');
      await client.ready;
      const request = client.request('index');
      breakIt(child);
      await assert.rejects(request, expected);
    }
  });
});

describe('baseline measurement on small fixtures', () => {
  let rows;
  let summary;
  let cold;
  before(async () => {
    const measure = async () => {
      const scratch = createScratch(root, root);
      ({ rows } = await measureBaseline({ scratch, plan: SMALL_PLAN }));
      summary = summarizeBaseline(rows, SMALL_PLAN);
    };
    const measureCold = async () => {
      const scratch = createScratch(root, root);
      prepareScratch(scratch);
      const { workloads } = await buildFixtures(scratch, SMALL_PLAN);
      const missing = { jobs: [{ ...workloads['mixed-256k'].jobs[0], sentinel: 'neverwritten' }] };
      const plan = { warmups: 0, warmPairs: 0, coldPairs: 1 };
      cold = await runCell({ arms: ['baseline'], workloadName: 'mixed-256k', workload: workloads['mixed-256k'], scratch, plan, dimensions: 2 });
      cold.push(...await runCell({ arms: ['baseline'], workloadName: 'missing', workload: missing, scratch, plan, dimensions: 2 }));
    };
    await Promise.all([measure(), measureCold()]);
  });

  it('records each stage and the whole request up to the sentinel hit', () => {
    for (const { inRequest, standalone } of Object.values(summary.stages)) {
      for (const field of ['requestNs', 'chunkWritesNs', 'vectorWritesNs', 'cursorWritesNs', 'searchNs', 'embedNs', 'unattributedIndexNs']) {
        assert.ok(inRequest[field] > 0, field);
      }
      const { samples: _samples, requestNs, ...parts } = inRequest;
      assert.ok(Math.abs(Object.values(parts).reduce((total, value) => total + value, 0) - requestNs) < 1);
      assert.ok(standalone.chunkStreamNs.mean > 0);
    }
    const primary = rows.find((row) => row.workload === 'primary-8m' && row.arm === 'baseline');
    assert.equal(primary.check.vectors, primary.chunks);
    assert.equal(primary.check.cursors[0].byteOffset, primary.inputBytes);
    assert.ok(primary.peakCombinedRssBytes > 0 && primary.cpuUserUs > 0);
  });

  it('indexes only the appended bytes on the append workload', () => {
    const append = rows.find((row) => row.workload === 'append-256k');
    assert.ok(append.chunks < append.check.chunkRows);
    assert.ok(append.check.cursors[0].byteOffset > append.inputBytes);
  });

  it('counts deleted sessions, removed cursors and retained moved sessions', () => {
    assert.equal(summary.cleanup.deletedSessions, 5);
    assert.equal(summary.cleanup.removedCursors, 7);
    assert.equal(summary.cleanup.retainedMovedSessions, 2);
    assert.equal(summary.cleanup.metadataCheckCalls, 25);
    assert.equal(summary.provider.externalCalls, 0);
  });

  it('includes the process launch in a cold request', () => {
    assert.ok(cold[0].ok);
    assert.ok(cold[0].durationNs > cold[0].jobs[0].workerNs * 2);
    assert.ok(cold[0].jobs[0].queueNs > cold[0].jobs[0].workerNs);
  });

  it('records a missing sentinel as a failed row without a machine path', () => {
    assert.equal(cold[1].ok, false);
    assert.match(cold[1].error, /sentinel neverwritten returned 0 hits/);
    assertNoMachinePaths(JSON.stringify(cold[1]));
  });

  it('rejects arms that store different data', () => {
    const [first, ...rest] = rows.filter((row) => row.kind === 'request' && row.workload === 'mixed-256k');
    assert.throws(() => assertParity([{ ...first, digest: 'other' }, ...rest]), /parity failure/);
  });
});

describe('published baseline', () => {
  const file = (name) => join(import.meta.dirname, name);

  it('matches its raw rows', () => {
    assert.ok(existsSync(file('baseline.json')), 'baseline.json is missing');
    const { manifest, rowsFile, schema: _schema, fixtures: _fixtures, ...stored } = JSON.parse(readFileSync(file('baseline.json'), 'utf8'));
    const packed = readFileSync(file('baseline.jsonl.gz'));
    assert.equal(sha256(packed), rowsFile.sha256);
    const rows = decodeRows(packed);
    assert.equal(rows.length, rowsFile.rows);
    assert.deepEqual(manifest.options, { ...FULL_PLAN });
    assert.deepEqual(manifest.git.productFilesChangedSinceBaseline, []);
    assert.deepEqual(JSON.parse(JSON.stringify(summarizeBaseline(rows, manifest.options))), stored);
    assert.equal(stored.cleanup.deletedSessions, 90);
    assert.equal(stored.cleanup.removedCursors, 100);
    assert.equal(stored.cleanup.retainedMovedSessions, 10);
    assert.equal(stored.provider.externalCalls, 0);
    for (const phases of Object.values(stored.cells)) {
      if (!phases.cold) continue;
      for (const arm of Object.values(phases.warm)) assert.ok(arm.samples >= 50);
      for (const arm of Object.values(phases.cold)) assert.ok(arm.samples >= 10);
    }
  });
});
