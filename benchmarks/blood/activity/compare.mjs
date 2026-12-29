/**
 * PAN-7963: the shipped reader, the TypeScript control and Blood, measured in
 * pairs on the same files. `compare` unpacks the pinned toolchain into scratch,
 * builds `native/` there, checks answers and faults, measures, and stores the
 * evidence. The rules of the verdict are here too and need no compiler.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bloodArm, createArm, NativeReader } from './bridge.mjs';
import { CONTROL_ARM, readActivity } from './control.mjs';
import { CELLS, createScratch, HELD_OUT_SEED, notification, PRIMARY_CELL, SEED, T0 } from './fixtures.mjs';
import {
  activityDigest, ArmHost, clock, CURRENT_ARM, describeCode, describeMachine, measureCell, pairedBootstrap, PLAN, quantile, saving, sha256, storedRows, summarize, writeEvidence,
} from './metrics.mjs';
import { casesFor, findCaseDifferences } from './oracle.mjs';
import { describeCorpus, prepareCorpus, resultRows } from './run.mjs';

const NATIVE = fileURLToPath(new URL('./native', import.meta.url));
export const nativeSources = () => readdirSync(NATIVE).sort().map((name) => `native/${name}`);
export const TOOLCHAIN = {
  version: readFileSync(join(NATIVE, '.blood-version'), 'utf8').trim(),
  release: 'https://github.com/anomalyco/blood/releases/tag/v0.0.26',
  archive: 'blood-0.0.26-linux-x86_64.tar.gz',
  archiveSha256: '48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6',
};
const CLANG = '/usr/bin/clang-18';

// -------------------------------------------------------------- toolchain ---

/** Verifies and unpacks the archive, then checks, tests and builds a copy of `native/`. Everything stays in `scratch`. */
export function buildReader(archive, scratch) {
  if (!archive) throw new Error(`compare needs --archive PATH, the file ${TOOLCHAIN.archive} of ${TOOLCHAIN.release}`);
  if (sha256(readFileSync(archive)) !== TOOLCHAIN.archiveSha256) throw new Error('the archive does not have the pinned SHA-256');
  const folder = (name) => { const path = join(scratch, name); mkdirSync(path); return path; };
  const toolchain = folder('toolchain');
  execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', toolchain]);
  const project = join(scratch, 'native');
  cpSync(NATIVE, project, { recursive: true });
  const env = { PATH: '/usr/bin:/bin', HOME: folder('blood-home'), XDG_CACHE_HOME: folder('blood-cache'), TMPDIR: folder('blood-tmp'), BLOOD_CC: CLANG, BLOOD_TOOLCHAIN: 'local', BLOOD_JOBS: '4' };
  const binary = join(scratch, 'reader');
  const steps = {};
  const blood = (name, ...args) => {
    const startedAt = clock();
    const { status, stdout, stderr } = spawnSync(join(toolchain, 'blood'), args, { cwd: project, env, encoding: 'utf8' });
    if (status !== 0) throw new Error(`blood ${args[0]} failed: ${(stderr || stdout).slice(-2_000)}`);
    steps[name] = { ms: Math.round(clock() - startedAt), lastLine: stdout.trim().split('\n').at(-1).replaceAll(scratch, '<scratch>') };
  };
  blood('version', '--version');
  if (!steps.version.lastLine.startsWith(`blood ${TOOLCHAIN.version} `)) throw new Error(`wrong compiler: ${steps.version.lastLine}`);
  blood('check', 'check');
  blood('test', 'test');
  blood('build', 'build', '-o', binary);
  return {
    binary,
    description: {
      ...TOOLCHAIN, clang: execFileSync(CLANG, ['--version'], { encoding: 'utf8' }).split('\n')[0], options: 'blood build -o reader (defaults: optimized, x86-64-v3, overflow checks on)',
      steps, binaryBytes: statSync(binary).size, binarySha256: sha256(readFileSync(binary)), sourceLines: nativeSources().filter((name) => name.endsWith('.blood')).reduce((sum, name) => sum + readFileSync(join(NATIVE, '..', name), 'utf8').split('\n').length - 1, 0),
    },
  };
}

// ------------------------------------------------------ answers and faults ---

/** Forms of ISO 8601 on both sides of what `Date.parse` takes; one small file each. */
const TIMESTAMPS = [
  '2026', '2026-12', '2026-12-20', '2026-02-30T10:00:09Z', '2026-04-31', '2026-02-32', '2026-00-10', '2026-13-01', '2024-02-29T23:59:59.999Z', '1969-12-31T23:59:59.999Z', '1900-03-01T00:00:00Z', '2000-02-29T00:00:00Z',
  '0000-01-01T00:00:00Z', '-000001-12-31T23:59:59Z', '-000000-01-01T00:00:00Z', '+002026-12-20T10:00:00Z', '+275760-09-13T00:00:00.000Z', '+275760-09-13T00:00:00.001Z', '-271821-04-20T00:00:00.000Z', '-271821-04-19T23:59:59.999Z',
  '2026-12-20T10:00Z', '2026-12-20T10:00:05.1Z', '2026-12-20T10:00:05.12Z', '2026-12-20T10:00:05.9999Z', '2026-12-20T10:00:05.000000001Z', '2026-12-20T24:00Z', '2026-12-20T24:00:00.001Z', '2026-12-20T23:59:60Z', '2026-12-20T25:00Z',
  '2026-12-20T10:00:05+05:30', '2026-12-20T10:00:05-11:45', '2026-12-20T10:00:05+00:00', '', 'Z', 'T', 'NaN', 'undefined', 'x2026-12-20T10:00:05Z',
];
const line = (record) => Buffer.from(JSON.stringify(record));
const codexCall = (args) => Buffer.from([
  { timestamp: new Date(T0).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'a', name: 'shell', arguments: args } },
  { timestamp: new Date(T0 + 5).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'a' } },
].map((record) => JSON.stringify(record)).join('\n'));

/** Cases for what only a native reader can get wrong: its own dates, texts and JSON inside JSON. */
export const NATIVE_CASES = [
  ...TIMESTAMPS.map((timestamp) => ({ name: `time ${JSON.stringify(timestamp)}`, files: { main: line({ type: 'user', timestamp }) }, query: { sinceMs: -8.64e15, untilMs: 8.64e15 } })),
  ...['{"cmd":"sleep 5 \ud800"}', '"sleep 5"', '"npx tsc"', '{"cmd":"sleep 5"} x', '{"cmd":"\\ud800;sleep 5"}', '\ufeff{"cmd":"sleep 5"}', '{"command":"sleep 5","cmd":5}', '[{"cmd":"sleep 5"}]', '{"cmd":"sleep 5\n"}']
    .map((args) => ({ name: `arguments ${JSON.stringify(args)}`, files: { main: codexCall(args) }, query: { kind: 'codex' } })),
  { name: 'ids that differ only in a broken pair', files: { main: Buffer.from([['\\ud800', 0], ['\\ud801', 1], ['\\ufffd', 2]].map(([id, ms]) => `{"type":"assistant","timestamp":"${new Date(T0 + ms).toISOString()}","message":{"content":[{"type":"tool_use","id":"${id}","name":"Read"}]}}`).concat(`{"type":"user","timestamp":"${new Date(T0 + 9).toISOString()}","message":{"content":[{"type":"tool_result","tool_use_id":"\\ud801"}]}}`).join('\n')) }, query: {} },
  { name: 'notification with escapes', files: { main: Buffer.from([line({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: { content: [{ type: 'tool_use', id: 'é', name: 'Bash', input: { command: 'npx tsc' } }] } }), JSON.stringify({ type: 'user', timestamp: new Date(T0 + 9).toISOString(), message: { content: notification('é') } }).replaceAll('<', '\\u003c').replace('é', '\\u00e9')].join('\n')) }, query: {} },
];

/** Runs every case and every cell of both seeds; the lists of differences must be empty. */
export async function checkAnswers(scratch, corpora, run) {
  const suites = [[`seed ${SEED}`, casesFor(SEED)], [`seed ${HELD_OUT_SEED}`, casesFor(HELD_OUT_SEED)], ['native cases', NATIVE_CASES]];
  const checks = [];
  for (const [suite, cases] of suites) {
    const root = join(scratch, `answers-${checks.length}-${process.hrtime.bigint()}`);
    mkdirSync(root);
    checks.push({ suite, cases: cases.length, differences: await findCaseDifferences(root, cases, run) });
  }
  for (const corpus of corpora) {
    const differences = [];
    for (const { id, query, digest } of corpus) {
      const actual = activityDigest(await run(query));
      if (actual !== digest) differences.push({ name: id, difference: `digest ${actual}` });
    }
    checks.push({ suite: `cells of seed ${corpus[0].seed}`, cases: corpus.length, differences });
  }
  return checks;
}

const isGone = (pid) => !existsSync(`/proc/${pid}`);

/** What the real binary and its bridge do when something breaks. `large` takes long enough to be interrupted. */
export async function checkFaults(binary, large) {
  const request = { files: [large.path], kind: large.kind, branch: large.branch, sinceMs: large.sinceMs, untilMs: large.untilMs };
  const faults = [];
  const failing = async (name, reader, pattern, provoke = () => {}) => {
    reader.start();
    const { pid } = reader;
    const asked = reader.ask(request).then(() => 'answered', (error) => error.message);
    provoke(pid);
    const outcome = await asked;
    const gone = isGone(pid);
    // The next request gets a new process and a right answer, or the fault was not contained.
    reader.deadlineMs = 60_000;
    const next = await reader.ask(request).then(({ result }) => result !== null, () => false);
    await reader.close();
    faults.push({ name, outcome, childGone: gone, nextRequestAnswered: next, ok: pattern.test(outcome) && gone && next });
  };
  await failing('process killed during a request', new NativeReader({ command: binary }), /process exited \(SIGKILL\)/, (pid) => process.kill(pid, 'SIGKILL'));
  // A stopped process never answers, so the deadline always passes.
  await failing('deadline of a process that hangs', new NativeReader({ command: binary, deadlineMs: 50 }), /deadline passed/, (pid) => process.kill(pid, 'SIGSTOP'));
  const limited = new NativeReader({ command: binary, responseLimit: 100 });
  const over = await limited.ask(request).then(() => 'answered', (error) => error.message);
  faults.push({ name: 'answer over the limit', outcome: over, childGone: limited.pid === null, ok: over === 'answer over the limit' && limited.pid === null });

  const reader = new NativeReader({ command: binary });
  reader.start();
  const { pid } = reader;
  const rejected = await reader.ask({ ...request, kind: 'kimi' }).then(() => 'answered', (error) => error.message);
  const missing = await reader.ask({ ...request, files: [`${large.path}.none`] }).then(({ result }) => result, (error) => error.message);
  const after = await reader.ask(request).then(({ result }) => result !== null, () => false);
  faults.push({ name: 'rejected request keeps the process', outcome: rejected, samePid: reader.pid === pid, nextRequestAnswered: after, ok: rejected === 'rejected: unknown kind' && reader.pid === pid && after });
  faults.push({ name: 'missing file is null', outcome: JSON.stringify(missing), ok: missing === null });
  await reader.close();
  faults.push({ name: 'closed pipe ends the process', outcome: isGone(pid) ? 'process ended' : 'process lives', ok: isGone(pid) });
  return faults;
}

// ---------------------------------------------------------------- verdict ---

export const THRESHOLDS = { primarySaving: 0.3, worsening: 0.05 };
const CONTROLS = ['current', 'control'];
export const HELD_OUT_CELL = `${PRIMARY_CELL}/${HELD_OUT_SEED}`;

/** The rows a decision uses: a repeated cell counts with its repetition only. */
export const decisiveRows = (rows) => {
  const last = new Map();
  for (const row of rows) last.set(row.cell, Math.max(last.get(row.cell) ?? 1, row.attempt ?? 1));
  return rows.filter((row) => (row.attempt ?? 1) === last.get(row.cell));
};

const peakRss = (row) => row.memory.peakRss / 1024 ** 2;

/** Pairs of one cell and phase: rows of the same block. A block with a failed sample is no pair. */
function pairsOf(rows, versus, challenger, value) {
  const byBlock = Map.groupBy(rows.filter((row) => row.ok), (row) => row.block);
  const pairs = [...byBlock.values()].map((block) => [versus, challenger].map((arm) => block.find((row) => row.arm === arm))).filter(([left, right]) => left && right);
  return [pairs.map(([left]) => value(left)), pairs.map(([, right]) => value(right))];
}

/** Savings of `challenger` against `versus` for warm jobs and bursts: time at p50 and p95, and peak memory at p95. */
export function comparisonsOf(rows, challenger = 'blood', against = CONTROLS) {
  const measured = decisiveRows(rows).filter((row) => row.phase === 'warm' || row.phase === 'burst');
  return [...Map.groupBy(measured, (row) => `${row.cell} ${row.phase}`).values()].flatMap((group) => against.map((versus) => {
    const compareAt = (q, value) => {
      const [left, right] = pairsOf(group, versus, challenger, value);
      if (left.length === 0) return null;
      return { from: quantile(left, q), to: quantile(right, q), saving: pairedBootstrap(left, right, saving(q)) };
    };
    const milliseconds = (row) => row.ms;
    return {
      cell: group[0].cell, phase: group[0].phase, versus, challenger, attempt: group[0].attempt ?? 1, pairs: pairsOf(group, versus, challenger, milliseconds)[0].length,
      p50: compareAt(0.5, milliseconds), p95: compareAt(0.95, milliseconds), peakRss: compareAt(0.95, peakRss),
    };
  }));
}

/** `pass`, `fail` or `unclear`: is the saving at least `floor`, and is the interval on one side of it? */
function test(measure, floor) {
  if (measure === null) return 'fail';
  const { low, high } = measure.saving;
  if (low >= floor) return 'pass';
  return high < floor ? 'fail' : 'unclear';
}

/** Every rule of the plan with its outcome. */
export function rulesOf(comparisons) {
  const percent = (value) => `${(value * 100).toFixed(1)}%`;
  const rule = (comparison, name, measure, floor) => ({
    rule: name, cell: comparison.cell, phase: comparison.phase, versus: comparison.versus, floor, outcome: test(measure, floor),
    ...(measure && { saving: percent(measure.saving.estimate), interval: [percent(measure.saving.low), percent(measure.saving.high)] }),
  });
  return comparisons.filter(({ cell }) => cell !== HELD_OUT_CELL).flatMap((comparison) => {
    const primary = comparison.cell === PRIMARY_CELL;
    return [
      primary && comparison.phase === 'warm'
        ? rule(comparison, 'primary p95 at least 30% lower', comparison.p95, THRESHOLDS.primarySaving)
        : rule(comparison, 'p95 not more than 5% higher', comparison.p95, -THRESHOLDS.worsening),
      rule(comparison, 'peak memory not more than 5% higher', comparison.peakRss, -THRESHOLDS.worsening),
      ...(primary && comparison.phase === 'burst' ? [rule(comparison, 'four-job makespan lower', comparison.p50, 0)] : []),
    ];
  });
}

export const unclearCells = (rows) => [...new Set(rulesOf(comparisonsOf(rows)).filter(({ outcome }) => outcome === 'unclear').map(({ cell }) => cell))];

/** `go` means: worth a production validation. `reject` and `uncertain` carry their reasons. */
export function decide({ rows, answers, faults }) {
  const rules = rulesOf(comparisonsOf(rows));
  const reasons = [
    ...answers.filter(({ differences }) => differences.length > 0).map(({ suite, differences }) => `${differences.length} wrong answers in ${suite}`),
    ...faults.filter(({ ok }) => !ok).map(({ name }) => `fault not contained: ${name}`),
    ...(rows.some((row) => row.arm === 'blood' && !row.ok) ? [`${rows.filter((row) => row.arm === 'blood' && !row.ok).length} failed samples of Blood`] : []),
    ...rules.filter(({ outcome }) => outcome === 'fail').map((rule) => `${rule.rule}: ${rule.cell} ${rule.phase} against ${rule.versus} saves ${rule.saving}`),
  ];
  const unclear = rules.filter(({ outcome }) => outcome === 'unclear').map((rule) => `${rule.rule}: ${rule.cell} ${rule.phase} against ${rule.versus} is unclear at ${rule.interval?.join(' to ')}`);
  return { verdict: reasons.length > 0 ? 'reject' : unclear.length > 0 ? 'uncertain' : 'go', reasons: reasons.length > 0 ? reasons : unclear, rules };
}

// -------------------------------------------------------------------- run ---

async function measureIdle(arms, { id: cell, query }, scratch, record) {
  for (const arm of arms) {
    const host = new ArmHost(arm, scratch);
    for (let warmup = 0; warmup < PLAN.warmups; warmup += 1) await host.batch([query]);
    for (let block = 0; block < 5; block += 1) record({ phase: 'idle', cell, arm: arm.name, block, position: 0, ...await host.idle(1_000) });
    await host.close();
  }
}

export async function compare(out, { archive, plan = PLAN, cells = CELLS } = {}) {
  const startedAt = new Date().toISOString();
  const machine = describeMachine();
  const files = ['fixtures.mjs', 'metrics.mjs', 'run.mjs', 'oracle.mjs', 'control.mjs', 'bridge.mjs', 'compare.mjs', ...nativeSources()];
  const code = describeCode(files);
  if (code.readerChangedSinceBaseline.length > 0) throw new Error(`the reader changed since the planned baseline: ${code.readerChangedSinceBaseline}`);
  const runId = `compare-${startedAt.replace(/[-:]|\.\d+/g, '')}`;
  const scratch = createScratch();
  const rows = [];
  try {
    const { binary, description } = buildReader(archive, scratch);
    const corpus = await prepareCorpus(scratch, SEED, cells);
    const heldOut = await prepareCorpus(scratch, HELD_OUT_SEED, cells);
    const native = createArm({ binary });
    const answers = {
      blood: await checkAnswers(scratch, [corpus, heldOut], (query) => native.run(query, null)),
      control: await checkAnswers(scratch, [corpus, heldOut], (query) => readActivity(query)),
    };
    await native.close();
    const primary = corpus.find(({ id }) => id === PRIMARY_CELL) ?? corpus.at(-1);
    const faults = await checkFaults(binary, primary.query);

    const arms = [CURRENT_ARM, CONTROL_ARM, bloodArm(binary)];
    const measure = async ({ id: cell, query, digest }, seed, cellPlan, attempt = 1) => {
      process.stderr.write(`[blood-activity] ${cell} attempt ${attempt}\n`);
      await measureCell({ cell, query, expected: digest, arms, plan: cellPlan, scratch, seed, record: (row) => rows.push({ runId, attempt, ...row }) });
    };
    for (const cell of corpus) {
      await measure(cell, SEED, plan);
      if (unclearCells(rows).includes(cell.id)) await measure(cell, SEED, { ...plan, warmPairs: plan.warmPairs * 2, bursts: plan.bursts * 2, coldPairs: 0, probes: 0, key: 'repeat' }, 2);
    }
    const confirming = heldOut.find(({ id }) => id === PRIMARY_CELL);
    if (confirming) await measure({ ...confirming, id: HELD_OUT_CELL }, HELD_OUT_SEED, { ...plan, coldPairs: 0, bursts: 0, probes: 0 });
    await measureIdle(arms, primary, scratch, (row) => rows.push({ runId, attempt: 1, ...row }));

    const stored = storedRows(rows);
    const described = describeCorpus(corpus);
    const heldOutCells = describeCorpus(heldOut);
    const decision = decide({ rows: stored, answers: answers.blood, faults });
    const manifest = writeEvidence(out, 'results', {
      issue: 'PAN-7963', runId, mode: 'compare', seed: SEED, heldOutSeed: HELD_OUT_SEED, startedAt, finishedAt: new Date().toISOString(),
      command: `node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs compare --archive ${TOOLCHAIN.archive}`,
      code, machine, loadavgAtEnd: describeMachine().loadavg, toolchain: description, plan, thresholds: THRESHOLDS,
      cells: described, heldOutCells, answers, faults, summary: summarizeAttempts(stored, described, heldOutCells), verdict: decision.verdict, reasons: decision.reasons,
    }, [...resultRows(corpus), ...resultRows(heldOut), ...stored]);
    return `recorded ${manifest.runId}: ${manifest.verdict}${manifest.reasons.length > 0 ? `\n${manifest.reasons.join('\n')}` : ''}`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The table of each attempt on its own. */
export function summarizeAttempts(rows, cells, heldOutCells) {
  const known = [...cells, ...heldOutCells.filter(({ id }) => id === PRIMARY_CELL).map((cell) => ({ ...cell, id: HELD_OUT_CELL }))];
  return [...Map.groupBy(rows, (row) => row.attempt)].flatMap(([attempt, group]) => summarize(group, known).map((entry) => ({ attempt, ...entry })));
}
