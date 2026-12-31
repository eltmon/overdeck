import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AS_PREDICTED, classify, compareAll, CONTROLS, observedOf, witnessErrors } from './classify.mjs';
import { exploreControls, PROFILES, SAMPLES_PER_PROFILE } from './explore.mjs';
import { compactJson, readJson, witnessDifferences } from './run.mjs';
import { brokenRules } from './trace.mjs';

const saved = await readJson('witnesses.json');
const scenarios = await readJson('scenarios.json');
const plan = { profiles: PROFILES.map(({ name }) => name), samplesPerProfile: SAMPLES_PER_PROFILE };
const errorsAfter = (change) => {
  const file = structuredClone(saved);
  change(file);
  return witnessErrors(file, plan).join('\n');
};

test('the committed file has every row, class, control and sample, and they follow from each other', () => {
  assert.deepEqual(witnessErrors(saved, plan), []);
  assert.equal(saved.samples.length, PROFILES.length * SAMPLES_PER_PROFILE);
  assert.equal(saved.counts.samplesMatching + saved.counts.samplesDifferent, saved.samples.length);
});

test('the class follows from the replay, and nothing else confirms', () => {
  const { rule, trace, observed } = saved.violations.find((entry) => entry.class === 'confirmed');
  assert.equal(classify(rule, trace, observed), 'confirmed');
  assert.equal(classify(rule, trace, undefined), 'unresolved');
  assert.equal(classify(rule, trace, { ...observed, divergence: { seq: 2, wanted: 'A token', offered: [] } }), 'fidelity-gap');
  assert.equal(classify(rule, trace, { ...observed, events: observed.events.slice(1) }), 'divergence');
  assert.equal(classify(rule, trace, { ...observed, post: { ...observed.post, menu: true } }), 'divergence');
  assert.equal(classify(rule, trace, { ...observed, probe: 'unanswered' }), 'divergence');
  assert.equal(classify('false-success', trace, observed), 'model-only');
  assert.equal(classify(rule, trace, { ...observed, rules: [] }), 'confirmed', 'copied rules must not count');
});

test('a class, a rule or a count that does not follow is rejected', () => {
  for (const other of ['divergence', 'fidelity-gap', 'model-only', 'unresolved', 'proven']) assert.match(errorsAfter((file) => { file.violations[0].class = other; }), /but the replay says "confirmed"/);
  assert.match(errorsAfter((file) => { file.violations[0].observed.rules = []; }), /recorded rules do not follow/);
  assert.match(errorsAfter((file) => { file.violations[0].observed.events.pop(); }), /replay says "divergence"/);
  assert.match(errorsAfter((file) => { file.counts.samplesMatching += 1; }), /counts are not those/);
  assert.match(errorsAfter((file) => { file.violations.push({ ...file.violations[0], trace: { ...file.violations[0].trace, id: 'again' } }); }), /a second trace for/);
});

test('a missing witness, control, sample or replayed row is rejected', () => {
  assert.match(errorsAfter((file) => { file.violations.pop(); }), /counts are not those/);
  assert.match(errorsAfter((file) => { file.controls.pop(); }), /the control reservation-kept is missing/);
  assert.match(errorsAfter((file) => { file.samples.pop(); }), /9 samples of the profile lost-reply\+unreadable-token instead of 10/);
  assert.match(errorsAfter((file) => { delete file.violations[0].observed; }), /replayed row is missing/);
  assert.match(errorsAfter((file) => { delete file.controls[0].observed; }), /replayed row is missing/);
  assert.match(errorsAfter((file) => { delete file.samples[0].observed; }), /replayed row is missing/);
});

test('each control breaks its rule in the model and in the faulty replay, and its healthy twin holds in both', () => {
  assert.deepEqual(saved.controls.map(({ mutant }) => mutant), CONTROLS.map(({ mutant }) => mutant));
  for (const { rule, model, trace, observed, healthy } of saved.controls) {
    assert.deepEqual([model.faulty, model.healthy], ['violated', 'proved']);
    assert.ok(trace.expect.rules.includes(rule) && observedOf(trace, observed).rules.includes(rule));
    assert.deepEqual(brokenRules({ actions: healthy.actions, ...healthy.expect }), []);
  }
  assert.match(errorsAfter((file) => { file.controls[0].model.healthy = 'bounded'; }), /violated with the defect and bounded without it/);
  assert.match(errorsAfter((file) => { file.controls[0].observed.events.pop(); }), /the faulty replay does not break/);
});

test('a healthy twin that is not proved, or a defect that the model misses, ends the run', async () => {
  const answer = (healthy, faulty) => async ({ mutant }) => ({ run: { verdict: mutant ? faulty : healthy }, witness: null, aborted: null });
  await assert.rejects(exploreControls('', '', answer('bounded', 'violated')), /healthy twin of reservation-bypassed is bounded in races, not proved/);
  await assert.rejects(exploreControls('', '', answer('proved', 'proved')), /does not see the defect reservation-bypassed/);
});

test('duplicates on a surviving pane have a rule for each scope, and a copy on a replaced pane is none', () => {
  const confirmed = (rule) => saved.violations.filter((entry) => entry.rule === rule && entry.class === 'confirmed');
  const owners = (rule) => {
    assert.ok(confirmed(rule).length > 0, rule);
    return confirmed(rule)[0].observed.post.accepted[1];
  };
  const [again, retried, crossed] = ['duplicate-in-attempt', 'duplicate-on-retry', 'duplicate-across-callers'].map(owners);
  assert.ok(new Set(again).size < again.length);
  assert.deepEqual([new Set(retried).size, new Set(retried.map((copy) => copy[0])).size], [2, 1]);
  assert.equal(new Set(crossed.map((copy) => copy[0])).size, 2);
  const replaced = scenarios.find(({ id }) => id === 'new-supervisor');
  assert.equal(Object.keys(replaced.expect.post.accepted).length, 2);
  assert.deepEqual(replaced.expect.rules, []);
});

test('a lost reply and a retry go from the model to the replay without a change by hand', () => {
  const entry = saved.violations.find(({ rule, faults }) => rule === 'duplicate-on-retry' && faults.includes('reply lost'));
  assert.equal(entry.trace.origin, 'model');
  assert.deepEqual([entry.observed.events, entry.observed.post, entry.observed.probe], [entry.trace.expect.events, entry.trace.expect.post, entry.trace.expect.probe]);
});

test('the comparison keeps a sample that differs, cuts a healthy twin where its schedule ends, and needs every row', async () => {
  const sample = saved.samples.find(({ observed }) => observed === AS_PREDICTED);
  const [control] = saved.controls;
  const row = (trace) => ({ ...trace.expect, divergence: null });
  const replay = async (jobs) => jobs.map(({ trace, defect }) => {
    if (trace.id === sample.trace.id) return { ...row(trace), probe: 'unanswered' };
    if (defect !== 'none') return row(trace);
    return trace.actions.length === control.trace.actions.length ? { ...row(trace), divergence: { seq: 3, wanted: 'S echo', offered: [] } } : { ...row(trace), post: control.healthy.expect.post, events: [] };
  });
  const result = await compareAll({ violations: [], samples: [sample] }, [control], replay);
  assert.deepEqual([result.counts.samplesMatching, result.counts.samplesDifferent, result.samples[0].observed.probe], [0, 1, 'unanswered']);
  assert.equal(result.controls[0].healthy.actions.length, 2);
  await assert.rejects(compareAll({ violations: [], samples: [sample] }, [], async () => []), /0 rows for 1 traces/);
});

test('a fresh run is compared entry by entry', () => {
  const fresh = JSON.parse(compactJson(saved));
  assert.deepEqual(witnessDifferences(saved, fresh), []);
  fresh.samples[3].observed = null;
  fresh.violations.shift();
  assert.deepEqual(witnessDifferences(saved, fresh), [saved.violations[0].trace.id, saved.samples[3].trace.id]);
});
