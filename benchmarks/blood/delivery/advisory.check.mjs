/**
 * PAN-8104: checks of the advisory check itself. The rows are synthetic, except
 * in the last tests, which kill a real run, replay a real finding, and compare the `cases` mode with the per-case tests.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx --test benchmarks/blood/delivery/advisory.check.mjs
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import { admitted, changedEvidence, explore, openOut, openResult, parseArgs, UsageError } from './advisory.mjs';
import { annotations, buildReport, escapeAnnotation, NOTICE, renderMarkdown, sanitize } from './advisory-report.mjs';
import { buildModel } from './explore.mjs';
import { ROWS_MARK } from './fake-tmux.ts';
import { healthOf, judge, MAX_RETRIES, MINIMAL_IDS, minimalCases, replayJobs, traceKey } from './findings.mjs';
import { CONTROLS } from './mutations.mjs';
import { PILOT_DIR, readEvidence, readJson, REPO_ROOT } from './run.mjs';
import { FRESH, parseActions, SCENARIOS, TRACE_SCHEMA } from './scenarios.mjs';

const exec = promisify(execFile);
const temp = await mkdtemp(join(tmpdir(), 'blood-advisory-'));
after(() => rm(temp, { recursive: true, force: true }));

const lines = await readEvidence();
const summary = await readJson('witnesses.json');
/** What a healthy replay gives. Taken from the scenarios and not from baseline.json, because scenarios may follow a protocol change. */
const scenarioRows = SCENARIOS.map(({ id, actions, expect }) => ({ id, steps: actions.length, events: expect.events, post: expect.post, violations: [], unmetRequirements: [], divergence: null, recovers: true }));

const RULE = 'provisional-success';
const HEALTHY = { ok: true };
const DONE = { type: 'result', actor: 'B', result: 'deduplicated' };
const trace = (id, actions = ['A read-poison', 'B read-poison', 'B paste']) => ({
  schema: TRACE_SCHEMA, id, title: `Trace ${id}`, origin: 'model', initial: { ...FRESH }, requires: [],
  actions: parseActions(actions), expect: { events: [DONE], post: { ...FRESH } },
});
/** A complete row on which the rule held. */
const row = (id, change = {}) => ({ id, steps: 3, events: [DONE], post: { ...FRESH }, violations: [], unmetRequirements: [], divergence: null, recovers: true, ...change });
const judged = (change, { rule = RULE, health = HEALTHY } = {}) => judge(rule, trace('t'), { row: row('t', change) }, health);

test('each step of the verdict rule gives its own verdict', () => {
  const broken = { violations: [RULE] };
  const divergence = { seq: 2, wanted: 'B read-poison', offered: ['B paste'] };
  assert.deepEqual([judged({}).verdict, judged({}).sameOutcome], ['no-longer-reproduced', true]);
  assert.deepEqual([judged(broken).verdict, judged(broken).sameOutcome], ['still-present', true]);
  assert.deepEqual([judged({ ...broken, events: [] }).verdict, judged({ ...broken, events: [] }).sameOutcome], ['still-present', false]);
  assert.equal(judged({ ...broken, divergence }).verdict, 'still-present');
  assert.equal(judged({ recovers: false }, { rule: 'no-recovery' }).verdict, 'still-present');

  const diverged = judged({ divergence, steps: 1 });
  assert.equal(diverged.verdict, 'diverged');
  assert.match(diverged.reason, /step 2 wants B read-poison; the real code offers B paste/);

  const inconclusive = {
    'unmet-precondition': [judged({ unmetRequirements: [2] }), judged({ ...broken, unmetRequirements: [2] }), judged({ ...broken, unmetRequirements: undefined })],
    incomplete: [judged({ steps: 2 }), judged({ events: [] }), judged({ recovers: null }, { rule: 'no-recovery' })],
    'harness-drift': [judged({}, { health: { ok: false } }), judged({}, { health: null })],
    'missing-row': [judge(RULE, trace('t'), undefined, HEALTHY), judge(RULE, trace('t'), {}, HEALTHY)],
    'wrong-row': [judge(RULE, trace('t'), { row: row('other') }, HEALTHY)],
    'invalid-trace': [judge(RULE, { ...trace('t'), actions: [] }, { row: row('t', { steps: 0 }) }, HEALTHY)],
    'unhandled-command': [judge(RULE, trace('t'), { problem: { kind: 'unhandled-command', detail: 'x' } }, HEALTHY)],
  };
  for (const [kind, verdicts] of Object.entries(inconclusive)) {
    for (const { verdict, reason } of verdicts) {
      assert.equal(verdict, 'inconclusive', kind);
      assert.ok(reason.startsWith(`${kind}: `), `${kind}: ${reason}`);
    }
  }
});

test('a caller that waits for ever is not a repair, but a later break of the rule still counts', () => {
  const waiting = judged({ events: [{ ...DONE, actor: 'A' }] });
  assert.equal(waiting.verdict, 'inconclusive');
  assert.match(waiting.reason, /caller B has no result/);
  assert.equal(judged({ events: [], violations: [RULE] }).verdict, 'still-present');
});

/** A replay that answers each trace with `rowOf`; `end` stops the batch at a trace, as an unknown command does. */
function fakeRun({ rowOf = (job) => row(job.trace.id), end = () => false, change = (rows) => rows } = {}) {
  const calls = [];
  return {
    calls,
    run: async (_scratch, jobs) => {
      calls.push(jobs.map((job) => job.trace.id));
      const stop = jobs.findIndex(end);
      const rows = change([...scenarioRows, ...jobs.slice(0, stop < 0 ? undefined : stop).map(rowOf)]);
      if (stop < 0) return { rows, durationMs: 1 };
      throw new Error(`The replay failed:\nstdout | file\n${ROWS_MARK}${JSON.stringify(rows)}\n\n\u001b[31m FAIL \u001b[39m root file > traces from a file > replays every trace\n\u001b[31mUnhandledTmuxCommand\u001b[39m: The fake terminal does not know this command: kill-server\n`);
    },
  };
}
const jobsOf = (...ids) => ids.map((id) => ({ trace: trace(id), defect: 'none' }));
const kinds = (outcomes) => outcomes.map((outcome) => outcome.problem?.kind ?? outcome.row.id);

test('every row is checked against its own job before it is used', async () => {
  const jobs = jobsOf('a', 'b', 'c');
  const replay = async (change) => kinds((await replayJobs(temp, jobs, fakeRun({ change }).run)).outcomes);
  assert.deepEqual(await replay((rows) => rows), ['a', 'b', 'c']);
  const wrongCount = ['wrong-row-count', 'wrong-row-count', 'wrong-row-count'];
  assert.deepEqual(await replay((rows) => rows.filter((entry) => entry.id !== 'b')), wrongCount);
  assert.deepEqual(await replay((rows) => [...rows, row('d')]), wrongCount);
  assert.deepEqual(await replay((rows) => rows.slice(1)), wrongCount);
  assert.deepEqual(await replay(() => []), wrongCount);
  assert.deepEqual(await replay((rows) => [...rows.slice(0, -2), rows.at(-1), rows.at(-2)]), ['a', 'wrong-row', 'wrong-row']);
});

test('an invalid or repeated trace is left out and does not stop the others', async () => {
  const jobs = [...jobsOf('a', 'b', 'a'), { trace: { ...trace('c'), actions: [] }, defect: 'none' }, { trace: trace('a'), defect: 'poison-trusted' }];
  const { run, calls } = fakeRun();
  assert.deepEqual(kinds((await replayJobs(temp, jobs, run)).outcomes), ['a', 'b', 'invalid-trace', 'invalid-trace', 'a']);
  assert.deepEqual(calls, [['a', 'b', 'a']]);
});

test('an unknown command costs only its own trace', async () => {
  const jobs = jobsOf('a', 'b', 'c', 'd');
  const { run, calls } = fakeRun({ end: (job) => job.trace.id === 'b' });
  const { scenarios, outcomes } = await replayJobs(temp, jobs, run);
  assert.deepEqual(kinds(outcomes), ['a', 'unhandled-command', 'c', 'd']);
  assert.equal(outcomes[1].problem.detail, 'UnhandledTmuxCommand: The fake terminal does not know this command: kill-server');
  assert.deepEqual(calls, [['a', 'b', 'c', 'd'], ['c', 'd']]);
  assert.equal(scenarios.length, SCENARIOS.length);
  assert.deepEqual(jobs.map((job, index) => judge(RULE, job.trace, outcomes[index], HEALTHY).verdict), ['no-longer-reproduced', 'inconclusive', 'no-longer-reproduced', 'no-longer-reproduced']);
});

test('a batch starts again at most ten times, and never without a line of rows', async () => {
  const ids = Array.from({ length: MAX_RETRIES + 3 }, (_, index) => `t${index}`);
  const always = fakeRun({ end: () => true });
  const { outcomes } = await replayJobs(temp, jobsOf(...ids), always.run);
  assert.equal(always.calls.length, 1 + MAX_RETRIES);
  assert.deepEqual(kinds(outcomes), [...Array(MAX_RETRIES + 1).fill('unhandled-command'), 'not-run', 'not-run']);

  let attempts = 0;
  const silent = await replayJobs(temp, jobsOf('a', 'b'), async () => { attempts += 1; throw new Error('The replay failed:\nno rows'); });
  assert.equal(attempts, 1);
  assert.deepEqual(kinds(silent.outcomes), ['not-run', 'not-run']);
  assert.deepEqual(silent.scenarios, []);
});

test('the harness is healthy only with every scenario and every planted defect', () => {
  const controls = CONTROLS.map(({ mutant, rule }) => ({ mutant, rule, faulty: { row: row('c', { violations: [rule] }) }, healthy: { row: row('c') } }));
  const health = healthOf(scenarioRows, controls);
  assert.deepEqual([health.ok, health.scenarios, health.details], [true, SCENARIOS.length, []]);
  assert.deepEqual(health.controls.map(({ faulty, healthy }) => [faulty, healthy]), [[true, false], [true, false], [true, false]]);

  const altered = (index, change) => scenarioRows.map((entry, position) => (position === index ? { ...entry, ...change } : entry));
  const control = (change) => controls.map((entry, index) => (index === 1 ? { ...entry, ...change } : entry));
  const bad = {
    'no scenario': [[], controls],
    'a missing scenario': [scenarioRows.slice(1), controls],
    'a scenario twice': [[...scenarioRows, scenarioRows[0]], controls],
    'other events': [altered(0, { events: [] }), controls],
    'another end state': [altered(0, { post: { ...scenarioRows[0].post, terminal: false } }), controls],
    'a broken rule': [altered(0, { violations: [RULE] }), controls],
    'an unmet requirement': [altered(0, { unmetRequirements: [12] }), controls],
    'a divergence': [altered(0, { divergence: { seq: 1, wanted: 'x', offered: [] } }), controls],
    'a control that is not seen': [scenarioRows, control({ faulty: { row: row('c') } })],
    'a control without a faulty row': [scenarioRows, control({ faulty: { problem: { kind: 'not-run', detail: '' } } })],
    'a control that the healthy terminal also shows': [scenarioRows, control({ healthy: { row: row('c', { violations: [RULE] }) } })],
    'a control without a healthy row': [scenarioRows, control({ healthy: undefined })],
    'no control': [scenarioRows, []],
  };
  for (const [name, [rows, planted]] of Object.entries(bad)) assert.equal(healthOf(rows, planted).ok, false, name);
});

test('a finding keeps its key under another id, title, origin and profile, and loses it with another schedule', () => {
  const base = trace('a');
  const key = traceKey(RULE, base);
  assert.equal(traceKey(RULE, { ...base, id: 'b', title: 'Other', origin: 'mutation', profile: 'crash', initial: Object.fromEntries(Object.entries(FRESH).reverse()) }), key);
  const others = [
    traceKey('stray-enter', base),
    traceKey(RULE, { ...base, initial: { ...FRESH, poison: true } }),
    traceKey(RULE, trace('a', ['A read-poison', 'B read-poison', 'B paste lost-after'])),
    traceKey(RULE, trace('a', ['B read-poison', 'A read-poison', 'B paste'])),
  ];
  assert.equal(new Set([key, ...others]).size, 5);
});

test('the archive must hold exactly the 11 minimal cases', () => {
  assert.deepEqual(minimalCases(lines, summary).map((line) => line.trace.id), [...MINIMAL_IDS]);
  const first = lines.find((line) => line.trace.id === MINIMAL_IDS[0]);
  assert.throws(() => minimalCases(lines.filter((line) => line !== first), summary), /exactly the 11/);
  assert.throws(() => minimalCases([...lines, first], summary), /exactly the 11/);
  assert.throws(() => minimalCases([], summary), /holds: none/);
  assert.throws(() => minimalCases(lines, { witnesses: summary.witnesses.slice(1).filter((entry) => entry.id !== MINIMAL_IDS[1]) }), /witnesses.json/);
});

test('changed evidence is named', async () => {
  assert.deepEqual(await changedEvidence(), []);
  assert.equal((await changedEvidence(temp)).length, 5);
});

test('a result says inconclusive and its phase until it is finished without a problem', async () => {
  const read = async (mode) => JSON.parse(await readFile(join(temp, `${mode}.json`), 'utf8'));
  const run = await openResult(temp, 'good');
  assert.deepEqual([(await read('good')).status, (await read('good')).phase], ['inconclusive', 'start']);
  await run.phase('replay');
  assert.deepEqual([(await read('good')).status, (await read('good')).phase], ['inconclusive', 'replay']);
  await run.finish();
  assert.equal((await read('good')).status, 'complete');

  const failed = await openResult(temp, 'failed');
  failed.problem('setup', 'x');
  await failed.finish();
  assert.deepEqual([(await read('failed')).status, (await read('failed')).problems], ['inconclusive', [{ kind: 'setup', detail: 'x' }]]);

  const unsure = await openResult(temp, 'unsure');
  unsure.result.findings.push({ verdict: 'inconclusive' });
  await unsure.finish();
  assert.equal((await read('unsure')).status, 'inconclusive');
});

test('wrong calls, a missing admission and an output folder in the repository are refused', async () => {
  for (const argv of [[], ['nope'], ['toString'], ['cases', '--nope', 'x'], ['cases', '--out'], ['cases', 'out', 'x']]) assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
  assert.deepEqual(parseArgs(['cases', '--out', '/x']), { mode: 'cases', options: { out: '/x' } });
  assert.deepEqual([{}, { CI: '' }, { OVERDECK_GATE_ADMISSION: '1' }].map(admitted), [false, false, false]);
  assert.deepEqual([{ CI: 'true' }, { OVERDECK_GATE_ADMISSION: '0' }, { OVERDECK_GATE_ADMITTED: '1' }].map(admitted), [true, true, true]);

  await symlink(PILOT_DIR, join(temp, 'link'));
  for (const folder of [REPO_ROOT, join(PILOT_DIR, 'new'), join(temp, 'link', 'new')]) await assert.rejects(openOut(folder), UsageError, folder);
  assert.equal(await openOut(join(temp, 'out', 'deep')), join(temp, 'out', 'deep'));
  await assert.rejects(exec(process.execPath, ['--import', 'tsx', join(PILOT_DIR, 'advisory.mjs'), 'cases', '--out', temp], { cwd: REPO_ROOT, env: { PATH: process.env.PATH } }), { code: 2 });
});

// --- The exploration, with the walks and rows of the archive in place of the compiler and the replay. ---

const recorded = await readJson('results.json');
const schedule = (entry) => traceKey('', entry);
const archivedRows = new Map(lines.filter((line) => line.observed).map((line) => [schedule(line.trace), line.observed]));
const controlRows = new Map(lines.filter((line) => line.kind === 'control').flatMap((line) => [[`${line.mutant}/${schedule(line.trace)}`, line.faulty], [`none/${schedule(line.trace)}`, line.healthy]]));
/** A trace as the line of the model that it came from. */
const modelLine = ({ actions, expect }) => ({
  actions: actions.map(({ actor, op, outcome }) => [actor, op, ...(outcome && outcome !== 'ok' ? [outcome] : [])].join(' ')),
  events: expect.events, post: { ...expect.post, accepted: [expect.post.accepted[1] ?? 0, expect.post.accepted[2] ?? 0] },
});
const ofKind = (kind) => lines.filter((line) => line.kind === kind);

function explorationOf() {
  return structuredClone({
    repetitions: 5, budgetProbe: recorded.budgetProbe, runs: recorded.runs,
    kinds: ofKind('witness').map((line) => ({ rule: line.rule, profile: line.profile, faults: line.faults, minimal: line.minimal, line: modelLine(line.trace) })),
    controls: ofKind('control').map((line) => ({ rule: line.rule, mutant: line.mutant, healthyVerdict: 'proved', healthyStates: 1, faultyVerdict: 'violated', line: modelLine(line.trace) })),
    samples: ofKind('sample').map((line) => line.trace),
  });
}

/** Run the whole mode. `change` edits what was explored, `rowOf` edits one archived row or replaces its outcome. */
async function explored({ change = () => {}, rowOf = (own) => own } = {}) {
  const run = await openResult(temp, 'explore');
  const phases = [];
  const note = async () => { const file = JSON.parse(await readFile(join(temp, 'explore.json'), 'utf8')); phases.push([file.status, file.phase]); };
  await explore(run, {}, temp, {
    buildModel: async () => { await note(); return { binary: 'none', toolchain: {} }; },
    exploreAll: async () => { await note(); const found = explorationOf(); change(found); return found; },
    replayJobs: async (_scratch, jobs) => {
      await note();
      return {
        scenarios: scenarioRows,
        outcomes: jobs.map(({ trace: own, defect }) => {
          const known = controlRows.get(`${defect}/${schedule(own)}`) ?? archivedRows.get(schedule(own)) ?? { steps: 0, events: [], post: {}, violations: [], counts: {}, divergence: { seq: 1, wanted: 'x', offered: [] }, recovers: null };
          const answer = rowOf({ ...known, id: own.id, unmetRequirements: [] }, own, defect);
          return answer.problem ? answer : { row: answer };
        }),
      };
    },
  });
  await run.finish();
  const { result } = run;
  return { ...result, phases, kinds: result.problems.map((problem) => problem.kind), of: (verdict) => result.findings.filter((finding) => finding.verdict === verdict) };
}
const witness = (id) => lines.find((line) => line.trace.id === id);
const isTrace = (id) => { const key = schedule(witness(id).trace); return (own) => schedule(own) === key; };
const held = (own) => ({ ...own, violations: [] });

test('an unchanged tree adds nothing, whatever the order, profile and title of its findings', async () => {
  const plain = await explored();
  assert.deepEqual([plain.status, plain.problems, plain.findings.length], ['complete', [], plain.of('still-present').length]);
  assert.deepEqual([plain.walks.length, plain.capped.length, plain.conformance], [77, 10, { samples: 480, matching: 480 }]);
  assert.ok(plain.findings.every((finding) => finding.coverage === 'explored' && finding.sameOutcome));
  assert.ok(MINIMAL_IDS.every((id) => plain.findings.some((finding) => finding.id === id)));
  assert.deepEqual(plain.phases, [['inconclusive', 'build'], ['inconclusive', 'explore'], ['inconclusive', 'replay']]);

  const shuffled = await explored({ change: (found) => { found.kinds.reverse().forEach((kind) => { kind.profile = 'other'; }); } });
  const keys = (result) => result.findings.map((finding) => `${finding.key} ${finding.id} ${finding.verdict}`).sort();
  assert.deepEqual(keys(shuffled), keys(plain));
});

test('a violation without an archived key is added, also on a sampled path, and shorter ones come first', async () => {
  const quiet = ofKind('sample').filter((line) => line.observed.violations.length === 0);
  const [long, short] = [quiet.reduce((a, b) => (b.trace.actions.length > a.trace.actions.length ? b : a)), quiet.reduce((a, b) => (b.trace.actions.length < a.trace.actions.length ? b : a))];
  const own = new Set([schedule(long.trace), schedule(short.trace)]);
  const result = await explored({ rowOf: (known, entry) => (own.has(schedule(entry)) || entry.id.endsWith('-without-1') ? { ...known, violations: ['false-success'] } : known) });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.of('added').map((finding) => finding.trace.id), [short.trace.id, long.trace.id]);
  assert.equal(result.findings[0].verdict, 'added');
  const [first] = result.findings;
  assert.equal(first.id, `false-success-${traceKey('false-success', short.trace).slice(0, 8)}`);
  assert.match(first.reason, /shorter version also breaks the rule: leave out step 1$/);
});

test('a new model trace is added when the real code breaks its rule, and model-only when the rule holds', async () => {
  const change = (found) => { found.kinds.push({ rule: 'no-recovery', profile: 'races', faults: [], minimal: false, line: modelLine(ofKind('sample')[0].trace) }); };
  const broken = await explored({ change, rowOf: (own, entry) => (entry.id.startsWith('no-recovery-') ? { ...own, recovers: false } : own) });
  assert.deepEqual(broken.of('added').map((finding) => finding.rule), ['no-recovery']);
  const fine = await explored({ change });
  assert.deepEqual([fine.of('model-only').map((finding) => finding.rule), fine.status], [['no-recovery'], 'complete']);
});

test('a changed outcome stays present and is marked; a repaired case is no longer reproduced', async () => {
  const mine = isTrace('stray-enter-143');
  const one = (result) => result.findings.find((finding) => finding.id === 'stray-enter-143');
  const changed = one(await explored({ rowOf: (own, entry) => (mine(entry) ? { ...own, events: own.events.slice(1) } : own) }));
  assert.deepEqual([changed.verdict, changed.sameOutcome], ['still-present', false]);
  const repaired = await explored({ rowOf: (own, entry) => (mine(entry) ? held(own) : own) });
  assert.deepEqual([one(repaired).verdict, one(repaired).coverage, repaired.status], ['no-longer-reproduced', 'explored', 'complete']);
  const diverged = one(await explored({ rowOf: (own, entry) => (mine(entry) ? { ...held(own), divergence: { seq: 3, wanted: 'x', offered: [] } } : own) }));
  assert.equal(diverged.verdict, 'diverged');
});

test('an archived finding that nobody explored again gets its own verdict and is never a fix for that', async () => {
  const mine = isTrace('stray-enter-143');
  const change = (found) => { found.kinds = found.kinds.filter((kind) => !mine({ ...witness('stray-enter-143').trace, actions: parseActions(kind.line.actions) })); };
  const one = (result) => result.findings.find((finding) => finding.id === 'stray-enter-143');
  const missing = await explored({ change });
  assert.deepEqual([one(missing).coverage, one(missing).verdict], ['not-explored', 'still-present']);
  assert.ok(missing.phases.some(([, phase]) => phase === 'archive-replay'));
  const repaired = await explored({ change, rowOf: (own, entry) => (mine(entry) ? held(own) : own) });
  assert.deepEqual([one(repaired).coverage, one(repaired).verdict], ['not-explored', 'no-longer-reproduced']);
});

test('each thing that can go wrong is a problem of its own kind', async () => {
  const walk = (values) => ({ change: (found) => { Object.assign(found.runs[0], values); } });
  const replaced = (id, answer) => ({ rowOf: (own, entry) => (entry.id === id ? answer(own) : own) });
  const cases = {
    'walk-timeout': walk({ aborted: 'deadline', verdict: null, reason: 'deadline' }),
    'walk-memory': walk({ aborted: 'memory', verdict: null, reason: 'memory' }),
    'walk-unknown': walk({ verdict: 'bounded', reason: 'max-depth' }),
    'walk-missing': { change: (found) => { found.runs.shift(); } },
    'not-deterministic': walk({ deterministic: false }),
    'missing-witness': { change: (found) => { found.kinds = found.kinds.filter((kind) => kind.rule !== 'stray-enter'); } },
    'missing-samples': { change: (found) => { found.samples.pop(); } },
    probe: { change: (found) => { found.budgetProbe.conclusion = 'violated'; } },
    'control-not-seen': { change: (found) => { found.controls[0].line = null; } },
    conformance: replaced('sample-races-1', (own) => ({ ...own, events: [] })),
    'wrong-row-count': replaced('stray-enter-143', () => ({ problem: { kind: 'wrong-row-count', detail: 'x' } })),
    'unhandled-command': replaced('stray-enter-143', () => ({ problem: { kind: 'unhandled-command', detail: 'x' } })),
    'harness-drift': { rowOf: (own, entry) => (entry.id.startsWith('archived-control') ? held(own) : own) },
  };
  for (const [kind, options] of Object.entries(cases)) {
    const result = await explored(options);
    assert.deepEqual([result.kinds, result.status], [[kind], 'inconclusive'], kind);
  }
  const unseen = await explored({ rowOf: (own, entry, defect) => (entry.id === 'control-poison-trusted' && defect !== 'none' ? held(own) : own) });
  assert.match(unseen.problems[0].detail, /poison-trusted in the replay/);
  const diverged = await explored(replaced('sample-races-1', (own) => ({ ...own, divergence: { seq: 1, wanted: 'x', offered: [] } })));
  assert.match(diverged.problems[0].detail, /1 of 480 sampled paths: sample-races-1$/);

  const capped = await explored(walk({ verdict: 'bounded', reason: 'max-states' }));
  assert.deepEqual([capped.status, capped.capped.includes(recorded.runs[0].id), capped.walks[0].pilot], ['complete', true, recorded.runs[0].conclusion]);
});

test('a wrong toolchain archive is refused before anything is unpacked', async () => {
  await writeFile(join(temp, 'wrong.tar.gz'), 'not the toolchain');
  await mkdir(join(temp, 'build'));
  await assert.rejects(buildModel(join(temp, 'wrong.tar.gz'), join(temp, 'build')), /Native comparison blocked/);
  await assert.rejects(readFile(join(temp, 'build', '.nobackup')), { code: 'ENOENT' });
});

// --- The report. ---

const PLACES = [['/repo', '<repo>'], ['/home/someone', '<home>'], ['/home/someone/.overdeck', '<overdeck-home>'], ['/runner/temp', '<runner-temp>']];
const CONTEXT = { commit: 'c0ffee', pullRequestHead: 'beef', event: 'pull_request', sources: { subjects: { 'src/lib/tmux-dedup.ts': 'aa' } }, subjectsChangedSincePilot: [], sourcesHash: 'same', pilotRuns: recorded.runs };
const caseFile = {
  phase: 'done', problems: [], sourcesHash: 'same', durations: { totalMs: 900 }, health: { controls: CONTROLS.map(({ mutant, rule }) => ({ mutant, rule, faulty: true, healthy: false })) },
  findings: minimalCases(lines, summary).map(({ rule, trace: own, observed }) => ({ id: own.id, rule, key: traceKey(rule, own), verdict: 'still-present', reason: 'r', sameOutcome: true, coverage: 'archived', trace: own, observed })),
};
const exploreFile = { ...await explored(), sourcesHash: 'same', durations: { totalMs: 30_000 }, toolchain: { version: 'blood 0.0.26', clang: 'clang 18', archiveSha256: 'ff' } };
/** A schedule that the archive does not hold and that breaks its rule for real: a known one with one more step. */
const newFailure = (() => {
  const known = witness('stray-enter-143');
  const own = { ...known.trace, id: 'stray-enter-9', actions: [...known.trace.actions, { seq: known.trace.actions.length + 1, actor: 'env', op: 'menu-open' }] };
  const key = traceKey('stray-enter', own);
  return { id: `stray-enter-${key.slice(0, 8)}`, rule: 'stray-enter', key, verdict: 'added', reason: 'the rule broke', sameOutcome: true, coverage: 'explored', trace: own, observed: known.observed };
})();
const reportOf = (change = {}) => buildReport({ cases: caseFile, explore: exploreFile, places: PLACES, ...change, context: { ...CONTEXT, ...change.context } });
const withFindings = (...findings) => ({ ...exploreFile, findings: [...findings, ...exploreFile.findings] });

test('a new failure is shown with its schedule, its real outcome and a command to replay it', () => {
  const report = reportOf({ explore: withFindings(newFailure) });
  const text = renderMarkdown(report);
  assert.deepEqual([report.status, report.findings.map((finding) => finding.id)], ['complete', [newFailure.id]]);
  assert.match(report.result, /^1 new failure; 11 of the 11/);
  for (const part of [`### \`${newFailure.id}\``, 'Rule: `stray-enter`', 'Faults: menu-open, operator-type', '1. A read-poison', '24. env menu-open', 'B sends Enter to pane 1 and submits text of the operator', 'End state: `pending=', `replay --from report.json --id ${newFailure.id}`]) assert.ok(text.includes(part), part);

  const many = Array.from({ length: 12 }, (_, index) => ({ ...newFailure, id: `new-${index}`, key: `k${index}` }));
  const long = reportOf({ explore: withFindings(...many) });
  assert.deepEqual([renderMarkdown(long).match(/^### /gm).length, renderMarkdown(long).includes('2 more in the artifact.')], [10, true]);
  assert.equal(annotations(long).filter((line) => line.startsWith('::warning')).length, 10);
});

test('the report names what was tested, counts verdicts and keeps the pilot apart', () => {
  const report = reportOf();
  const text = renderMarkdown(report);
  assert.deepEqual([report.status, report.problems, report.tested.commit, report.tested.pullRequestHead, report.toolchain.version], ['complete', [], 'c0ffee', 'beef', 'blood 0.0.26']);
  assert.deepEqual([report.cases.length, report.walks.length, report.findings.length, report.capped.length], [11, 77, 0, 10]);
  assert.ok(report.cases.every((entry) => entry.trace.actions.length > 0));
  assert.deepEqual([report.verdicts['stray-enter']['still-present'] > 0, report.maxWalkRssBytes > 0, report.durationsMs.explore.totalMs], [true, true, 30_000]);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) < 512 * 1024);
  assert.match(text, /\| --- \|\n\| `stray-enter-143`/);
  const [current, history] = text.split('## Pilot, for context only');
  assert.match(history, /30 without violation, 37 violated, 10 capped/);
  assert.doesNotMatch(current, /30 without|37 violated|10 capped/);
  assert.deepEqual(annotations(report).map((line) => line.split(' ')[0]), ['::notice']);
});

test('every report starts with the notice and claims no safety', () => {
  const failed = { ...exploreFile, phase: 'explore', problems: [{ kind: 'setup', detail: 'x' }], findings: [], walks: undefined, capped: undefined, controls: undefined, conformance: undefined, toolchain: undefined };
  const reports = [reportOf(), reportOf({ cases: null }), reportOf({ explore: null }), reportOf({ cases: null, explore: null }), reportOf({ explore: failed })];
  for (const report of reports) {
    const text = renderMarkdown(report);
    assert.equal(report.notice, NOTICE);
    assert.ok(text.startsWith(NOTICE));
    assert.ok(text.includes('This does not show exactly-once delivery.'));
    assert.doesNotMatch(JSON.stringify(report).replaceAll(NOTICE, '') + text.replaceAll(NOTICE, ''), /\bholds?\b|is safe|delivers exactly once/);
  }
  for (const part of [/not a safety verdict/, /may hold a merge while it runs/, /cancelled on the current head/, /finding never holds one/]) assert.match(NOTICE, part);
});

test('a missing, stopped, stale or unsure part and a failed step make the report inconclusive, and the rest is shown', () => {
  const unsure = { ...caseFile, findings: caseFile.findings.map((finding, index) => (index === 0 ? { ...finding, verdict: 'inconclusive', reason: 'unmet-precondition: x' } : finding)) };
  const steps = JSON.stringify({ build: { outcome: 'failure', conclusion: 'success' }, cases: { outcome: 'success', conclusion: 'success' }, cache: { outcome: 'skipped' } });
  const cases = {
    'not-run': { explore: null },
    stopped: { explore: { ...exploreFile, phase: 'replay' } },
    'stale-result': { explore: { ...exploreFile, sourcesHash: 'other' } },
    'inconclusive-finding': { cases: unsure },
    'walk-timeout': { explore: { ...exploreFile, problems: [{ kind: 'walk-timeout', detail: 'races/stray-enter' }] } },
    setup: { context: { steps } },
  };
  for (const [kind, change] of Object.entries(cases)) {
    const report = reportOf(change);
    const text = renderMarkdown(report);
    assert.deepEqual([report.status, report.problems.map((problem) => problem.kind)], ['inconclusive', [kind]], kind);
    assert.ok(report.result.startsWith(`Inconclusive (${kind})`), report.result);
    assert.ok(text.includes('`stray-enter-143`'), kind);
    assert.equal(annotations(report).filter((line) => line.startsWith('::warning')).length, 2, kind);
  }
  assert.match(reportOf(cases.setup).problems[0].detail, /step build failed/);
  assert.equal(reportOf({ context: { steps: 'broken' } }).status, 'inconclusive');
  assert.equal(reportOf({ cases: null, explore: null }).problems.length, 2);
});

test('paths of the machine and line breaks reach no output', () => {
  const detail = `Error at /repo/src/a.ts\r\n in /home/someone/.overdeck/tmp/blood-delivery/run-aB3xYz/traces.json, /home/someone/x and /runner/temp/y 100%\n${'long '.repeat(200)}`;
  const report = reportOf({ explore: { ...exploreFile, problems: [{ kind: 'setup', detail }] } });
  const lines_ = annotations(report);
  for (const text of [report.problems[0].detail, renderMarkdown(report), JSON.stringify(report), ...lines_]) assert.doesNotMatch(text, /\/repo|\/home|\/runner|run-aB3xYz|\r/);
  assert.match(report.problems[0].detail, /^Error at <repo>\/src\/a\.ts in <scratch>\/traces\.json, <home>\/x and <runner-temp>\/y 100% long/);
  assert.equal(report.problems[0].detail.length, 300);
  assert.ok(lines_.every((line) => !line.includes('\n') && line.split('::').slice(2).join('::').length <= 300));
  assert.equal(escapeAnnotation('100% a\nb'), '100%25 a b');
  assert.ok(escapeAnnotation('%'.repeat(400)).length <= 300);
  assert.match(escapeAnnotation('%'.repeat(400)), /^(%25)+$/);
  assert.equal(sanitize('a', [[undefined, 'x'], ['', 'y'], ['/', 'z']]), 'a');
});

test('replaying a finding from a report gives the same verdict, and the report mode always exits 0', { timeout: 120_000 }, async () => {
  assert.ok(admitted(process.env), 'Run this file through scripts/gate-admitted.mjs.');
  const home = join(temp, 'report-home');
  await mkdir(join(home, 'tmp'), { recursive: true });
  const env = { ...process.env, OVERDECK_HOME: home, GITHUB_STEP_SUMMARY: join(temp, 'summary.md'), GITHUB_ACTIONS: 'true', STEPS: '' };
  const advisory = (...args) => exec(process.execPath, ['--import', 'tsx', join(PILOT_DIR, 'advisory.mjs'), ...args], { cwd: REPO_ROOT, env, maxBuffer: 16 * 1024 * 1024 });
  await writeFile(join(temp, 'given.json'), JSON.stringify(reportOf({ explore: withFindings(newFailure) })));
  const replayed = async (...id) => {
    await advisory('replay', '--from', join(temp, 'given.json'), '--out', join(temp, 'replayed'), ...id);
    return JSON.parse(await readFile(join(temp, 'replayed', 'replay.json'), 'utf8')).findings.map((finding) => [finding.id, finding.verdict]);
  };
  const [one, all, empty] = [await replayed('--id', newFailure.id), await replayed(), await advisory('report', '--out', join(temp, 'nothing'))];
  // A pull request may repair this very rule; then the replay must not call the finding a failure either.
  const broken = all.find(([id]) => id === 'stray-enter-143')[1] === 'still-present';
  assert.deepEqual([one.length, one[0][0], one[0][1] === 'added'], [1, newFailure.id, broken]);
  assert.deepEqual([all.length, all.find(([id]) => id === newFailure.id)], [12, one[0]]);
  await assert.rejects(replayed('--id', 'unknown'), { code: 2 });
  assert.ok(empty.stdout.startsWith(NOTICE) && empty.stdout.includes('::warning title=Blood delivery::'));
  assert.ok((await readFile(join(temp, 'summary.md'), 'utf8')).startsWith(NOTICE));
  assert.equal(JSON.parse(await readFile(join(temp, 'nothing', 'report.json'), 'utf8')).status, 'inconclusive');
});

test('a run that is killed leaves its phase behind', { timeout: 60_000 }, async () => {
  assert.ok(admitted(process.env), 'Run this file through scripts/gate-admitted.mjs.');
  await mkdir(join(temp, 'killed-home', 'tmp'), { recursive: true });
  await exec('mkfifo', [join(temp, 'fifo')]); // reading it never ends, so the run waits in its phase
  const child = spawn(process.execPath, ['--import', 'tsx', join(PILOT_DIR, 'advisory.mjs'), 'explore', '--toolchain', join(temp, 'fifo'), '--out', join(temp, 'killed')],
    { cwd: REPO_ROOT, env: { ...process.env, OVERDECK_HOME: join(temp, 'killed-home') }, stdio: 'ignore' });
  const ended = new Promise((resolve) => { child.on('exit', (_code, signal) => resolve(signal)); });
  const read = async () => JSON.parse(await readFile(join(temp, 'killed', 'explore.json'), 'utf8').catch(() => '{}'));
  while ((await read()).phase !== 'build' && child.exitCode === null) await new Promise((resolve) => { setTimeout(resolve, 50); });
  child.kill('SIGKILL');
  assert.equal(await ended, 'SIGKILL');
  assert.deepEqual([(await read()).status, (await read()).phase], ['inconclusive', 'build']);
});

test('the red per-case tests are exactly the cases that are not repaired', { timeout: 300_000 }, async () => {
  assert.ok(admitted(process.env), 'Run this file through scripts/gate-admitted.mjs: it starts two replays.');
  await mkdir(join(temp, 'home', 'tmp'), { recursive: true });
  const env = { ...process.env, OVERDECK_HOME: join(temp, 'home'), OVERDECK_GATE_ADMITTED: '1' };
  await exec(process.execPath, ['--import', 'tsx', join(PILOT_DIR, 'advisory.mjs'), 'cases', '--out', join(temp, 'cases')], { cwd: REPO_ROOT, env });
  const { findings } = JSON.parse(await readFile(join(temp, 'cases', 'cases.json'), 'utf8'));
  assert.deepEqual(findings.map((finding) => finding.id), [...MINIMAL_IDS]);

  const config = join(PILOT_DIR, 'vitest.config.mjs');
  const { stdout } = await exec(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', config, '--reporter=json'], { cwd: REPO_ROOT, env, maxBuffer: 16 * 1024 * 1024 })
    .catch((error) => { if (error.code === 1 && error.stdout) return error; throw error; }); // the red cases make Vitest exit 1
  const results = JSON.parse(stdout.slice(stdout.indexOf('{'))).testResults.flatMap((file) => file.assertionResults).filter((result) => result.title.includes(' keeps '));
  assert.equal(results.length, 11);
  const red = results.filter((result) => result.status !== 'passed').map((result) => result.title.split(' ')[0]);
  // One test alone cannot see that the harness drifted, so such a case is green there.
  assert.deepEqual(red.sort(), findings.filter((finding) => finding.verdict !== 'no-longer-reproduced' && !finding.reason.startsWith('harness-drift')).map((finding) => finding.id).sort());
});
