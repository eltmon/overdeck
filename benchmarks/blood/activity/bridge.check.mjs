/**
 * PAN-7963: the bridge contains every fault, and the verdict follows the recorded thresholds.
 *
 * With `BLOOD_ACTIVITY_ARCHIVE=<release archive>` it also builds the native reader and checks its
 * answers, its faults and a small comparison live. The stored results hold the same checks of the
 * measured build, and `report.check.mjs` reads them.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

import { NativeReader } from './bridge.mjs';
import { buildReader, comparisonsOf, compare, decide, decisiveRows, NATIVE_CASES, unclearCells } from './compare.mjs';
import { readActivity } from './control.mjs';
import { CELLS, createScratch, PRIMARY_CELL } from './fixtures.mjs';
import { readEvidence } from './metrics.mjs';
import { findCaseDifferences } from './oracle.mjs';

let scratch;
before(() => { scratch = createScratch(); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });

const EMPTY = { firstAt: null, lastAt: null, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [] };
const REQUEST = { files: [], kind: 'claude', branch: null, sinceMs: 0, untilMs: 1 };

/** A stand-in for the native process: `answer` is the body of a function of the parsed request. */
const fake = (answer, options = {}) => new NativeReader({
  command: process.execPath,
  args: ['-e', `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { const request = JSON.parse(line); const EMPTY = ${JSON.stringify(EMPTY)}; const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n'); ${answer} })`],
  ...options,
});
const isGone = (pid) => !existsSync(`/proc/${pid}`);

test('requests use one process and get their own answers', async () => {
  const reader = fake('send({ id: request.id, result: { ...EMPTY, folders: [String(request.id)] } })');
  const first = await reader.ask(REQUEST);
  const { pid } = reader;
  const second = await reader.ask(REQUEST);
  assert.deepEqual([first.result.folders, second.result.folders], [['1'], ['2']]);
  assert.equal(reader.pid, pid);
  await reader.close();
  assert.ok(isGone(pid));
});

for (const [name, answer, message, options] of [
  ['a wrong id', 'send({ id: request.id + 1, result: EMPTY })', /wrong id 2/],
  ['a missing id', 'send({ result: EMPTY })', /wrong id/],
  ['an answer that is not JSON', 'process.stdout.write("{\\n")', /not JSON/],
  ['an answer without a result', 'send({ id: request.id })', /wrong shape/],
  ['a time that is no whole number', 'send({ id: request.id, result: { ...EMPTY, model: [[1, 2.5]] } })', /wrong shape/],
  ['a lost field', 'send({ id: request.id, result: { ...EMPTY, tool: undefined } })', /wrong shape/],
  ['two answers', 'process.stdout.write(JSON.stringify({ id: request.id, result: EMPTY }) + "\\n{}\\n")', /more than one answer/],
  ['an answer over the limit', 'process.stdout.write("x".repeat(5000))', /over the limit/, { responseLimit: 4_096 }],
  ['an exit', 'process.exit(7)', /process exited \(7\)/],
  ['a signal', 'process.kill(process.pid, "SIGKILL")', /process exited \(SIGKILL\)/],
  ['a closed output', 'process.stdout.end(() => process.exit(0))', /process exited \(0\)/],
]) {
  test(`${name} fails the request and leaves no process`, async () => {
    const reader = fake(answer, options);
    reader.start();
    const { pid } = reader;
    await assert.rejects(reader.ask(REQUEST), message);
    assert.ok(isGone(pid));
    assert.equal(reader.pid, null);
  });
}

test('a pipe that broke before the request fails the request', async () => {
  const reader = fake('');
  reader.start();
  const { pid } = reader;
  process.kill(pid, 'SIGKILL');
  await assert.rejects(reader.ask(REQUEST), /process exited|pipe failed/);
  assert.ok(isGone(pid));
});

test('a program that is not there fails the request', async () => {
  await assert.rejects(new NativeReader({ command: join(scratch, 'none') }).ask(REQUEST), /could not start: ENOENT/);
});

test('the deadline of sixty seconds kills and reaps the process', async () => {
  const reader = fake('');
  reader.start();
  const { pid } = reader;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const asked = reader.ask(REQUEST);
    mock.timers.tick(59_999);
    assert.equal(reader.pid, pid);
    mock.timers.tick(1);
    await assert.rejects(asked, /deadline passed/);
    assert.ok(isGone(pid));
  } finally {
    mock.timers.reset();
  }
});

test('a rejected request keeps the process, and what it says on stderr is cut at 8 KiB', async () => {
  const reader = fake('if (request.kind === "claude") send({ id: request.id, error: "no" }); else { process.stderr.write("e".repeat(20000), () => process.exit(1)); }');
  await assert.rejects(reader.ask(REQUEST), /rejected: no/);
  const { pid } = reader;
  await assert.rejects(reader.ask(REQUEST), /rejected: no/);
  assert.equal(reader.pid, pid);
  await assert.rejects(reader.ask({ ...REQUEST, kind: 'codex' }), (error) => error.message.length < 8 * 1024 + 100 && error.message.includes('eeee'));
});

test('the control has the oracle\'s answer to the native cases', async () => {
  const root = join(scratch, 'native-cases');
  mkdirSync(root);
  assert.deepEqual(await findCaseDifferences(root, NATIVE_CASES, (query) => readActivity(query)), []);
});

// A comparison with made-up times: `ms(arm, phase, block)`.
const madeUp = (ms, { attempt = 1, rss = () => 100 } = {}) => CELLS.flatMap(({ id: cell }) => ['warm', 'burst'].flatMap((phase) => Array.from({ length: 50 }, (_, block) => ['current', 'control', 'blood'].map((arm) => (
  { cell, phase, arm, block, attempt, ok: true, ms: ms(arm, phase, block, cell), memory: { peakRss: rss(arm) * 1024 ** 2 } }
))).flat()));
const passed = { answers: [{ suite: 'x', differences: [] }], faults: [{ name: 'x', ok: true }] };
const times = { current: 200, control: 100, blood: 50 };
const steady = (arm, _phase, block) => times[arm] + (block % 5);

test('the verdict is go only when every rule passes', () => {
  assert.deepEqual((({ verdict, reasons }) => ({ verdict, reasons }))(decide({ rows: madeUp(steady), ...passed })), { verdict: 'go', reasons: [] });
  const slow = decide({ rows: madeUp((arm, phase, block) => (arm === 'blood' ? 80 : times[arm]) + (block % 5)), ...passed });
  assert.equal(slow.verdict, 'reject');
  assert.match(slow.reasons.join(), /primary p95 at least 30% lower: claude-32m-mixed warm against control saves 19\.\d%/);
  const small = decide({ rows: madeUp((arm, phase, block, cell) => (arm === 'blood' && cell === 'codex-256k' ? 120 : times[arm]) + (block % 5)), ...passed });
  assert.match(small.reasons.join(), /p95 not more than 5% higher: codex-256k warm against control/);
  const heavy = decide({ rows: madeUp(steady, { rss: (arm) => (arm === 'blood' ? 110 : 100) }), ...passed });
  assert.match(heavy.reasons.join(), /peak memory not more than 5% higher/);
});

test('a wrong answer, a fault or a failed sample rejects a fast challenger', () => {
  const rows = madeUp(steady);
  assert.deepEqual(decide({ rows, answers: [{ suite: 'x', differences: [{}] }], faults: passed.faults }).reasons, ['1 wrong answers in x']);
  assert.deepEqual(decide({ rows, answers: passed.answers, faults: [{ name: 'deadline', ok: false }] }).reasons, ['fault not contained: deadline']);
  rows.find((row) => row.arm === 'blood').ok = false;
  const failed = decide({ rows, ...passed });
  assert.equal(failed.verdict, 'reject');
  assert.deepEqual(failed.reasons, ['1 failed samples of Blood']);
});

test('an interval across a threshold is uncertain, and only the repetition then counts', () => {
  const noisy = madeUp((arm, _phase, block, cell) => (cell === PRIMARY_CELL && arm === 'blood' ? (block % 14 === 0 ? 90 : 60) : times[arm]) + (block % 5));
  const first = decide({ rows: noisy, ...passed });
  assert.equal(first.verdict, 'uncertain');
  assert.deepEqual(unclearCells(noisy), [PRIMARY_CELL]);
  const repeated = [...noisy, ...madeUp(steady, { attempt: 2 }).filter((row) => row.cell === PRIMARY_CELL)];
  assert.ok(decisiveRows(repeated).filter((row) => row.cell === PRIMARY_CELL).every((row) => row.attempt === 2));
  assert.equal(decide({ rows: repeated, ...passed }).verdict, 'go');
});

test('only complete pairs are compared', () => {
  const rows = madeUp(steady);
  rows.find((row) => row.cell === PRIMARY_CELL && row.phase === 'warm' && row.arm === 'control').ok = false;
  const found = comparisonsOf(rows).filter((entry) => entry.cell === PRIMARY_CELL && entry.phase === 'warm');
  assert.deepEqual(found.map(({ versus, pairs }) => [versus, pairs]), [['current', 50], ['control', 49]]);
});

test('an archive that is not the pinned one is refused before it is unpacked', () => {
  assert.throws(() => buildReader(undefined, scratch), /--archive/);
  assert.throws(() => buildReader(import.meta.filename, scratch), /pinned SHA-256/);
  assert.equal(existsSync(join(scratch, 'toolchain')), false);
});

test('the compare command loads its module and reports what is missing', () => {
  const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'run.mjs'), 'compare', '--out', scratch], { env: { ...process.env, OVERDECK_GATE_ADMITTED: '1' }, encoding: 'utf8' });
  assert.match(stderr, /^compare failed: compare needs --archive PATH/m);
  assert.equal(status, 1);
});

const archive = process.env.BLOOD_ACTIVITY_ARCHIVE;
if (archive) {
  test('live: the native reader answers every case, contains faults and is measured next to both controls', async () => {
    const out = join(scratch, 'home');
    const plan = { warmups: 1, warmPairs: 3, coldPairs: 1, bursts: 2, probes: 1 };
    await compare(out, { archive, plan, cells: [CELLS[0], CELLS[2]] });
    const { manifest, rows } = readEvidence(out, 'results');
    for (const checks of Object.values(manifest.answers)) assert.deepEqual(checks.flatMap(({ differences }) => differences), []);
    assert.deepEqual(manifest.faults.filter(({ ok }) => !ok), []);
    const measured = rows.filter((row) => row.phase !== 'result');
    assert.deepEqual(measured.filter((row) => !row.ok), []);
    for (const arm of ['current', 'control', 'blood']) {
      assert.deepEqual(new Set(measured.filter((row) => row.arm === arm).map((row) => row.phase)), new Set(['prime', 'cold', 'warmup', 'warm', 'burst', 'probe', 'probe-control', 'idle']));
    }
    const blood = measured.find((row) => row.arm === 'blood' && row.phase === 'probe');
    for (const stage of ['discoveryMs', 'pipeMs', 'nativeMs', 'decodeMs']) assert.ok(blood.jobs[0].stages[stage] >= 0, stage);
    assert.ok(blood.memory.peakByProcess.child > 0 && blood.cpu.childOnCpuMs > 0);
    assert.doesNotMatch(readFileSync(join(out, 'results.json'), 'utf8'), /\/home\//);
  });
}
