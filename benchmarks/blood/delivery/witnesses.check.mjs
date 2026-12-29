import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classify, CONTROLS, gatherEvidence, predictionHolds, shorterTraces, summarize, witnessErrors } from './mutations.mjs';
import { readEvidence, readJson } from './run.mjs';
import { FRESH, parseActions, TRACE_SCHEMA } from './scenarios.mjs';

const recorded = await readJson('witnesses.json');
const lines = await readEvidence();
const copy = (value) => structuredClone(value);

const POST = { ...FRESH, accepted: { 1: 1 } };
const trace = {
  schema: TRACE_SCHEMA, id: 't', title: 'T', origin: 'model', initial: { ...FRESH }, requires: [],
  actions: parseActions(['A read-poison', 'A paste', 'env operator-type']), expect: { events: [], post: POST },
};
const row = { steps: 3, events: [], post: POST, violations: ['stray-enter'], counts: {}, divergence: null, recovers: true };

test('only a replayed trace with the predicted events and end state confirms a defect', () => {
  const classOf = (rule, observed) => classify(rule, trace, observed).classification;
  assert.equal(classOf('stray-enter', row), 'confirmed-implementation-defect');
  assert.equal(classOf('stray-enter', null), 'unresolved');
  assert.equal(classOf('stray-enter', { ...row, violations: [] }), 'model-only-defect');
  assert.equal(classOf('stray-enter', { ...row, post: { ...POST, poison: !POST.poison } }), 'unresolved');
  assert.equal(classOf('stray-enter', { ...row, divergence: { seq: 2, wanted: 'A paste', offered: [] } }), 'harness-gap');
  assert.equal(classOf('no-recovery', { ...row, recovers: false }), 'confirmed-implementation-defect');
  assert.equal(classOf('no-recovery', row), 'model-only-defect');
});

test('each planted defect gives a short trace; the faulty terminal shows it and the healthy one does not', () => {
  assert.deepEqual(recorded.controls.map((control) => [control.mutant, control.rule]), CONTROLS.map((control) => [control.mutant, control.rule]));
  for (const control of recorded.controls) {
    assert.deepEqual([control.model.healthy, control.model.faulty], ['proved', 'violated'], control.mutant);
    assert.deepEqual([control.faultyTerminalBreaksRule, control.healthyTerminalBreaksRule], [true, false], control.mutant);
    assert.ok(control.actions <= 24, control.mutant);
  }
});

test('every witness of the unmodified model has one class that follows from its replay', () => {
  assert.deepEqual(witnessErrors(recorded, lines), []);
  const ids = lines.filter((line) => line.kind === 'witness').map((line) => line.trace.id);
  assert.deepEqual(recorded.witnesses.map((entry) => entry.id), ids);
  assert.equal(Object.values(recorded.classes).reduce((sum, count) => sum + count, 0), ids.length);
  assert.ok(recorded.witnesses.every((entry) => entry.reason));
  assert.ok(lines.filter((line) => line.kind === 'witness').every((line) => line.trace.origin === 'model'));
});

test('the sampled paths behave as the model says, or are counted as different', () => {
  const samples = lines.filter((line) => line.kind === 'sample');
  assert.ok(samples.length > 0);
  assert.equal(recorded.conformance.matching, samples.filter((line) => predictionHolds(line.trace, line.observed)).length);
});

test('a changed class, a dropped witness, a healed control and a repeated id are found', () => {
  const relabelled = copy(recorded);
  relabelled.witnesses[0].classification = 'unresolved';
  assert.match(witnessErrors(relabelled, lines).join('\n'), /witnesses does not follow/);
  assert.match(witnessErrors(recorded, lines.slice(1)).join('\n'), /does not follow/);
  const healed = copy(lines);
  healed.find((line) => line.kind === 'control').faulty.violations = [];
  assert.match(witnessErrors(summarize(healed), healed).join('\n'), /the faulty terminal does not break/);
  assert.match(witnessErrors(recorded, [...lines, lines[0]]).join('\n'), /duplicate id/);
});

test('shrinking removes one action at a time and renumbers the rest', () => {
  assert.deepEqual(shorterTraces(trace).map((entry) => entry.actions.map((action) => `${action.seq} ${action.op}`)), [
    ['1 paste', '2 operator-type'], ['1 read-poison', '2 operator-type'], ['1 read-poison', '2 paste'],
  ]);
});

test('each replayed row is matched with its own trace', async () => {
  const line = (id) => ({ id });
  const toTrace = (input, { id, title, origin = 'model' }) => ({ ...trace, id, title, origin, source: input.id });
  const jobs = [];
  const gathered = await gatherEvidence({
    kinds: [{ rule: 'stray-enter', profile: 'races', faults: [], minimal: true, line: line('w') }],
    controls: CONTROLS.map((control) => ({ ...control, line: line(control.mutant) })),
    samples: [{ ...trace, id: 'sample-1' }],
  }, toTrace, async (all) => {
    jobs.push(...all);
    return all.map((job) => ({ ...row, counts: { job: `${job.trace.id}/${job.defect}` } }));
  });
  assert.equal(jobs.length, 1 + 3 + 3 + 1 + 3);
  assert.equal(gathered[0].observed.counts.job, `${gathered[0].trace.id}/none`);
  for (const control of gathered.filter((entry) => entry.kind === 'control')) {
    assert.deepEqual([control.faulty.counts.job, control.healthy.counts.job], [`${control.trace.id}/${control.mutant}`, `${control.trace.id}/none`]);
  }
  assert.equal(gathered.at(-1).observed.counts.job, 'sample-1/none');
  assert.equal(gathered[0].shorter.length, 3);
});
