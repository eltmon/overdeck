import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildModel, conclusion, exploreAll, FAULTS, LIMITS, modelArgs, parseModelOutput, PROFILES, REPETITIONS, runModel, SAMPLES_PER_PROFILE, shortestPerFaultSet, toTrace, walkLine,
} from './explore.mjs';
import { readJson } from './run.mjs';
import { RULES, traceErrors } from './trace.mjs';

const [{ call }] = await readJson('scenarios.json');

// Recorded output of the model, so that these checks need no compiler.
const WITNESS = {
  type: 'witness', rule: 'duplicate-across-callers', actions: ['A start', 'A token fail', 'B start', 'B token', 'B connect', 'A fallback'],
  events: [
    { seq: 2, type: 'fallback-attempt', attempt: 'A1' },
    { seq: 6, type: 'fallback-submit', attempt: 'A1', incarnation: 1, copies: ['B1', 'A1'], menu: false },
    { seq: 6, type: 'result', attempt: 'A1', told: 'delivered', path: 'tmux' },
  ],
  post: { composer: [], socket: true, menu: false, incarnation: 1 }, probe: 'deduplicated',
};
const SAMPLE = { ...WITNESS, type: 'sample', rule: 'any', actions: ['A start'], events: [], probe: 'injected' };
const PROVED = { verdict: 'proved', states: 39, transitions: 60, depth: 10 };
const output = (run, more = {}) => ({ run, witness: null, kinds: [], samples: [], aborted: null, wallMs: 1, cpuMs: 0, maxRssBytes: 1024, ...more });

/** A model that proves everything, except where `special` answers. */
function fakeModel(special = () => undefined) {
  const calls = [];
  const model = async (walk, options = {}) => {
    calls.push({ walk, options });
    const answer = special(walk, options, calls.length);
    if (answer) return answer;
    if (walk.maxStates === 20) return output({ ...PROVED, verdict: 'bounded', reason: 'max-states', states: 20 });
    return output(PROVED, { samples: options.samples ? [SAMPLE] : [] });
  };
  return { calls, model };
}
const explore = (model) => exploreAll('unused', 'unused', model);

test('only a finished walk may claim a result', () => {
  assert.equal(conclusion({ verdict: 'proved', aborted: null }), 'holds-within-bounds');
  assert.equal(conclusion({ verdict: 'violated', aborted: null }), 'violated');
  for (const walk of [{ verdict: 'bounded' }, { verdict: 'unknown' }, { verdict: 'sampled' }, { verdict: 'proved', aborted: 'deadline' }, { verdict: null }]) assert.equal(conclusion(walk), 'inconclusive', JSON.stringify(walk));
});

test('the plan is one profile without a fault, one for each fault, then the two pairs, within the agreed limits', () => {
  assert.deepEqual(LIMITS, { maxStates: 200_000, timeoutMs: 120_000, maxRssBytes: 1024 ** 3 });
  assert.equal(FAULTS.length, 10);
  assert.deepEqual(PROFILES.map(({ faults }) => faults), [[], ...FAULTS.map((fault) => [fault]), ['lost-reply', 'missing-socket'], ['lost-reply', 'unreadable-token']]);
  assert.deepEqual(modelArgs({ faults: ['lost-reply', 'missing-socket'], rule: 'duplicate-on-retry' }, { samples: 10 }), ['2', '0', '17', '200000', '10', '0']);
  assert.throws(() => modelArgs({ faults: ['power-cut'], rule: 'no-progress' }), /Unknown rule, control or fault/);
});

test('a line of the model becomes a trace that the shared schema accepts, with its whole prediction', () => {
  const { witness } = parseModelOutput(`${JSON.stringify(WITNESS)}\n`);
  const trace = toTrace(witness, { id: 'witness-1', title: 'Recorded witness', origin: 'model', call });
  assert.deepEqual(traceErrors(trace), []);
  assert.deepEqual(trace.actions[1], { seq: 2, actor: 'A', op: 'token', outcome: 'fail' });
  assert.deepEqual(trace.expect, { events: WITNESS.events, post: { composer: [], accepted: { 1: ['B1', 'A1'] }, socket: true, menu: false, incarnation: 1 }, probe: 'deduplicated', rules: ['duplicate-across-callers'] });
});

test('a rule that the model marks but its events do not show stops the run, in both directions', () => {
  const as = (line) => () => toTrace(line, { id: 'x', title: 'x', origin: 'model', call });
  assert.throws(as({ ...WITNESS, rule: 'false-success' }), /the model says "false-success", its events say \[duplicate-across-callers\]/);
  assert.throws(as({ ...WITNESS, rule: 'any' }), /the model says "any"/);
});

test('the shortest trace of each set of faults is kept', () => {
  const line = (...actions) => ({ actions });
  const kept = shortestPerFaultSet([line('A start', 'A token fail', 'B start'), line('B start', 'B token fail'), line('A start', 'env socket-missing', 'env socket-back'), line('A start', 'env socket-missing')]);
  assert.deepEqual(kept.map(({ actions }) => actions.length), [2, 3, 2]);
});

test('every walk records its bounds, counts and costs; a finished one runs three times', async () => {
  const { calls, model } = fakeModel();
  const { walks, skipped, samples, budgetProbe } = await explore(model);
  assert.equal(walks.length, PROFILES.length * RULES.length);
  assert.equal(calls.length, walks.length * REPETITIONS + PROFILES.length + 1);
  assert.deepEqual([skipped, samples.length, budgetProbe.conclusion, budgetProbe.end], [[], PROFILES.length, 'inconclusive', 'max-states']);
  assert.ok(calls.some(({ options }) => options.samples === SAMPLES_PER_PROFILE));
  for (const walk of walks) {
    for (const key of ['maxStates', 'states', 'transitions', 'depth', 'end']) assert.notEqual(walk[key], null, key);
    for (const key of ['wallMs', 'cpuMs', 'maxRssBytes']) assert.equal(walk[key].length, REPETITIONS, key);
  }
  assert.match(walkLine(walks[0]), /^races\/duplicate-in-attempt: holds-within-bounds \(exhausted; limit 200000 states\) 39 states, 60 transitions, depth 10/);
});

test('two repetitions that differ stop the run', async () => {
  const { model } = fakeModel((_walk, _options, count) => (count === 2 ? output({ ...PROVED, states: 40 }) : undefined));
  await assert.rejects(explore(model), /two repetitions of one walk differ/);
});

test('a cut-off walk runs once, is inconclusive with its reason, and keeps the pairs from running', async () => {
  const cut = (walk) => walk.faults[0] === 'menu' && walk.rule === 'no-progress';
  for (const [answer, end] of [[output({ ...PROVED, verdict: 'bounded', reason: 'max-states' }), 'max-states'], [output(null, { aborted: 'deadline' }), 'deadline'], [output(null, { aborted: 'memory' }), 'memory']]) {
    const { model } = fakeModel((walk) => (cut(walk) ? answer : undefined));
    const { walks, skipped } = await explore(model);
    const walk = walks.find((entry) => entry.profile === 'menu' && entry.rule === 'no-progress');
    assert.deepEqual([walk.conclusion, walk.end, walk.wallMs.length], ['inconclusive', end, 1]);
    assert.deepEqual(skipped.map(({ profile }) => profile), ['lost-reply+missing-socket', 'lost-reply+unreadable-token']);
    assert.equal(walks.length, (PROFILES.length - 2) * RULES.length);
  }
});

test('a budget of 20 states that claims a result stops the run', async () => {
  const { model } = fakeModel((walk) => (walk.maxStates === 20 ? output(PROVED) : undefined));
  await assert.rejects(explore(model), /20 states claimed a result/);
});

test('a deadline and a memory limit end the process and are recorded', async () => {
  // /usr/bin/yes ignores the numbers and never ends.
  const walk = { faults: [], rule: 'no-progress' };
  const [late, large] = await Promise.all([
    runModel('/usr/bin/yes', '/usr', walk, {}, { ...LIMITS, timeoutMs: 150 }),
    runModel('/usr/bin/yes', '/usr', walk, {}, { ...LIMITS, timeoutMs: 5000, maxRssBytes: 1 }),
  ]);
  assert.deepEqual([late.aborted, late.run, large.aborted, large.run], ['deadline', null, 'memory', null]);
});

test('without the pinned archive the native part is blocked, and nothing is extracted or reused', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'blood-supervisor-'));
  try {
    await mkdir(join(scratch, 'toolchain'));
    await writeFile(join(scratch, 'toolchain', 'blood'), 'an extracted copy');
    await writeFile(join(scratch, 'wrong.tar.gz'), 'not the archive');
    await assert.rejects(buildModel(undefined, scratch), /Native comparison blocked: pass --toolchain/);
    await assert.rejects(buildModel(join(scratch, 'none.tar.gz'), scratch), /Native comparison blocked: ENOENT/);
    await assert.rejects(buildModel(join(scratch, 'wrong.tar.gz'), scratch), /Native comparison blocked: the toolchain archive has the wrong SHA-256/);
    assert.deepEqual((await readdir(scratch)).sort(), ['toolchain', 'wrong.tar.gz']);
    assert.equal(await readFile(join(scratch, 'toolchain', 'blood'), 'utf8'), 'an extracted copy');
  } finally {
    await rm(scratch, { recursive: true });
  }
});
