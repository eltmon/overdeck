import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildModel, conclusion, distinctKinds, faultsOf, LIMITS, modelArgs, parseModelOutput, plannedRuns, PROFILES, reachable, runModel, toTrace } from './explore.mjs';
import { traceErrors } from './scenarios.mjs';

// Recorded output of the model, so that these checks need no compiler.
const POST = '{"pending":"","terminal":true,"poison":true,"target":1,"payloadState":"enter-attempted","incarnation":1,"dead":false,"menu":false,"composerPayload":0,"composerForeign":false,"accepted":[1,0]}';
const WITNESS = `{"type":"witness","rule":"provisional-success","actions":["A read-poison","A paste lost-after","env crash","B read-poison"],"events":[{"type":"paste","actor":"A","incarnation":1,"landed":true}],"post":${POST}}`;
const TINY = '{"type":"run","verdict":"bounded","reason":"max-states","states":20,"transitions":31,"depth":6}';
const plan = plannedRuns()[0];


test('a finished walk is the only one that may claim a result', () => {
  assert.equal(conclusion({ verdict: 'proved', aborted: null }), 'holds-within-bounds');
  assert.equal(conclusion({ verdict: 'violated', aborted: null }), 'violated');
  for (const run of [{ verdict: 'bounded' }, { verdict: 'unknown' }, { verdict: 'sampled' }, { verdict: 'proved', aborted: 'deadline' }, { verdict: null }]) {
    assert.equal(conclusion(run), 'inconclusive', JSON.stringify(run));
  }
});

test('a forced tiny budget is inconclusive and keeps its bound, states and frontier depth', () => {
  const { run } = parseModelOutput(`${TINY}\n`);
  assert.deepEqual([run.verdict, run.reason, run.states, run.depth, conclusion(run)], ['bounded', 'max-states', 20, 6, 'inconclusive']);
  assert.equal(modelArgs({ ...plan, maxStates: 20 })[12], '20');
});

test('a witness line becomes an ordered trace that the replay schema accepts', () => {
  const { witness } = parseModelOutput(`${WITNESS}\n`);
  const trace = toTrace(witness, { id: 'witness-1', title: 'Recorded witness' });
  assert.deepEqual(traceErrors(trace), []);
  assert.deepEqual(trace.actions.map((action) => [action.seq, action.actor, action.op, action.outcome]), [
    [1, 'A', 'read-poison', 'ok'], [2, 'A', 'paste', 'lost-after'], [3, 'env', 'crash', undefined], [4, 'B', 'read-poison', 'ok'],
  ]);
  assert.deepEqual(trace.expect.post.accepted, { 1: 1 });
});

test('the plan covers lost replies, races, failed reads, menus, dead and replaced panes and a crash, within the agreed limits', () => {
  assert.deepEqual(LIMITS, { maxStates: 200_000, maxDepth: 24, timeoutMs: 120_000, maxRssBytes: 1024 ** 3 });
  const total = (key) => Object.values(PROFILES).reduce((sum, { bounds }) => sum + bounds[key], 0);
  for (const key of ['reads', 'replies', 'crashes', 'replacements', 'deaths', 'menus', 'typing']) assert.ok(total(key) > 0, key);
  for (const { bounds, maxDepth } of Object.values(PROFILES)) {
    assert.ok(bounds.crashes <= 1 && bounds.replacements <= 1 && bounds.attempts <= 3);
    assert.ok(maxDepth === null || maxDepth === 24);
  }
  assert.ok(Object.values(PROFILES).findIndex(({ phase }) => phase === 'crash') > Object.values(PROFILES).findLastIndex(({ phase }) => phase === 'no-crash'));
  assert.equal(new Set(plannedRuns().map((run) => run.id)).size, plannedRuns().length);
  assert.equal(reachable('stray-enter', PROFILES['dead-pane'].bounds), false);
});

test('the shortest trace of each fault set is kept, and larger sets are marked instead of dropped', () => {
  const entry = (rule, ...actions) => ({ rule, profile: 'p', line: { actions } });
  assert.deepEqual(faultsOf(['A paste', 'A submit lost-after', 'env crash']), ['crash', 'submit lost-after']);
  const kinds = distinctKinds([
    entry('stray-enter', 'A paste', 'env operator-type', 'A submit'),
    entry('stray-enter', 'env operator-type', 'A submit'),
    entry('stray-enter', 'env operator-type', 'env crash', 'A submit'),
    entry('false-success', 'env crash', 'A submit'),
  ]);
  assert.deepEqual(kinds.map((kind) => [kind.rule, kind.faults, kind.line.actions.length, kind.minimal]), [
    ['stray-enter', ['operator-type'], 2, true], ['stray-enter', ['crash', 'operator-type'], 3, false], ['false-success', ['crash'], 2, true],
  ]);
});

test('a deadline and a memory limit abort the process and are recorded as inconclusive', async () => {
  // /usr/bin/yes ignores the numbers and never ends.
  const late = await runModel('/usr/bin/yes', '/usr', plan, {}, { ...LIMITS, timeoutMs: 150 });
  assert.deepEqual([late.aborted, late.run, conclusion({ ...late, verdict: null })], ['deadline', null, 'inconclusive']);
  const large = await runModel('/usr/bin/yes', '/usr', plan, {}, { ...LIMITS, timeoutMs: 5000, maxRssBytes: 1 });
  assert.equal(large.aborted, 'memory');
});

test('without the pinned archive the native part is blocked, with the reason', async () => {
  await assert.rejects(buildModel(undefined, '/nonexistent'), /Native comparison blocked: pass --toolchain/);
  await assert.rejects(buildModel('/nonexistent/blood.tar.gz', '/nonexistent'), /Native comparison blocked: ENOENT/);
  await assert.rejects(buildModel(process.execPath, '/nonexistent'), /wrong SHA-256/);
});
