/**
 * PAN-8105: replays the predictions of the model through the real code and
 * gives each one a class that follows from its replay.
 *
 * A control is one deliberate defect, planted in the model and, separately, in
 * the transport of the replay. It shows that the exercise can see a fault. It is
 * never a finding about the product, whose code is not changed.
 */
import { brokenRules, RULES, traceErrors } from './trace.mjs';

export const CONTROLS = Object.freeze([
  { mutant: 'reservation-bypassed', profile: 'races', rule: 'duplicate-across-callers' },
  { mutant: 'lost-reply-as-refused', profile: 'lost-reply', rule: 'crossed-after-ambiguous' },
  { mutant: 'reservation-kept', profile: 'races', rule: 'reservation-leak' },
]);

export const CLASSES = Object.freeze(['confirmed', 'divergence', 'fidelity-gap', 'model-only', 'unresolved']);

/** The observed row of a sample that did what the model predicted; writing the row again would double the file. */
export const AS_PREDICTED = 'as-predicted';

/** A valid prediction of nothing, for a schedule whose row is only recorded. */
const EMPTY = { events: [], post: { composer: [], accepted: {}, socket: true, menu: false, incarnation: 1 }, probe: 'injected', rules: [] };

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** What a replayed row shows. Its rules are worked out again from its events, never copied. */
export function observedOf(trace, { events, post, probe, divergence }) {
  return { events, post, probe, rules: divergence ? [] : brokenRules({ actions: trace.actions, events, post, probe }), divergence };
}

/** Whether the real code did all that was predicted: the same events in order, the same end state, the same probe. */
export function asPredicted(trace, row) {
  return row.divergence === null && ['events', 'post', 'probe'].every((part) => same(row[part], trace.expect[part]));
}

/** One class for one violation. Nothing is confirmed without a complete replay that agrees in every part. */
export function classify(rule, trace, row) {
  if (!row) return 'unresolved';
  if (row.divergence) return 'fidelity-gap';
  if (!asPredicted(trace, row)) return 'divergence';
  return brokenRules({ actions: trace.actions, events: row.events, post: row.post, probe: row.probe }).includes(rule) ? 'confirmed' : 'model-only';
}

const tally = (names, values) => Object.fromEntries(names.map((name) => [name, values.filter((value) => value === name).length]));

function countsOf({ violations, controls, samples }) {
  const matching = samples.filter(({ observed }) => observed === AS_PREDICTED).length;
  return { violations: violations.length, classes: tally(CLASSES, violations.map((entry) => entry.class)), controls: controls.length, samples: samples.length, samplesMatching: matching, samplesDifferent: samples.length - matching };
}

/** The same schedule for the healthy transport, up to the last step that it offers. Its row is recorded, not predicted. */
function healthyTwin({ mutant, trace }, steps, row) {
  return {
    ...trace, id: `control-${mutant}-healthy`, title: `The schedule of ${mutant} without the defect`, actions: trace.actions.slice(0, steps),
    expect: row, note: steps < trace.actions.length ? `Recorded from the replay. Without the defect the real code does not offer step ${steps + 1}.` : 'Recorded from the replay.',
  };
}

/** Replay every prediction. `replay` takes `{ trace, defect }` jobs and returns one row for each, in order. */
export async function compareAll({ violations, samples }, controls, replay) {
  const jobs = [
    ...violations.map(({ trace }) => ({ trace, defect: 'none' })),
    ...samples.map(({ trace }) => ({ trace, defect: 'none' })),
    ...controls.map(({ mutant, trace }) => ({ trace, defect: mutant })),
    ...controls.map(({ trace }) => ({ trace, defect: 'none' })),
  ];
  const rows = await replay(jobs);
  if (rows.length !== jobs.length) throw new Error(`${rows.length} rows for ${jobs.length} traces.`);
  const take = (count) => rows.splice(0, count);
  const [violationRows, sampleRows, faultyRows, healthyRows] = [take(violations.length), take(samples.length), take(controls.length), take(controls.length)];
  // A healthy transport may end the schedule early. A row that stopped proves nothing, so the part that exists runs by itself.
  const lengths = controls.map(({ trace }, index) => (healthyRows[index].divergence ? healthyRows[index].divergence.seq - 1 : trace.actions.length));
  const cut = controls.map((control, index) => ({ control, index })).filter(({ control, index }) => lengths[index] < control.trace.actions.length);
  const again = cut.length === 0 ? [] : await replay(cut.map(({ control, index }) => ({ trace: { ...control.trace, actions: control.trace.actions.slice(0, lengths[index]), expect: EMPTY }, defect: 'none' })));
  for (const [position, { index }] of cut.entries()) healthyRows[index] = again[position];
  const result = {
    violations: violations.map((entry, index) => ({ ...entry, class: classify(entry.rule, entry.trace, violationRows[index]), observed: observedOf(entry.trace, violationRows[index]) })),
    controls: controls.map((control, index) => {
      const twin = { ...control.trace, actions: control.trace.actions.slice(0, lengths[index]) };
      const { divergence, ...healthy } = observedOf(twin, healthyRows[index]);
      if (divergence) throw new Error(`The healthy twin of ${control.mutant} does not run.`);
      return { ...control, observed: observedOf(control.trace, faultyRows[index]), healthy: healthyTwin(control, lengths[index], healthy) };
    }),
    samples: samples.map(({ profile, trace }, index) => ({ profile, trace, observed: asPredicted(trace, sampleRows[index]) ? AS_PREDICTED : observedOf(trace, sampleRows[index]) })),
  };
  return { counts: countsOf(result), ...result };
}

function rowErrors(trace, observed, name) {
  if (!observed || !['events', 'post', 'probe', 'rules', 'divergence'].every((key) => Object.hasOwn(observed, key))) return [`${name}: the replayed row is missing or not complete`];
  return same(observed.rules, observedOf(trace, observed).rules) ? [] : [`${name}: the recorded rules do not follow from the replayed events`];
}

/** Every problem in witnesses.json: a missing row, a class or a count that does not follow, a control that shows nothing. */
export function witnessErrors(file, { profiles, samplesPerProfile }) {
  const { violations, controls, samples } = file;
  const errors = [];
  const traces = [...violations.map(({ trace }) => trace), ...controls.flatMap(({ trace, healthy }) => [trace, healthy]), ...samples.map(({ trace }) => trace)];
  const ids = traces.map((trace) => trace?.id);
  errors.push(...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `${id}: duplicate id`));
  errors.push(...traces.flatMap((trace) => traceErrors(trace).map((error) => `${trace?.id}: ${error}`)));
  if (errors.length > 0) return errors;

  const kinds = new Set();
  for (const { rule, profile, faults, trace, class: given, observed } of violations) {
    const kind = JSON.stringify([rule, profile, faults]);
    if (kinds.has(kind)) errors.push(`${trace.id}: a second trace for ${kind}`);
    kinds.add(kind);
    if (!RULES.includes(rule) || !trace.expect.rules.includes(rule)) errors.push(`${trace.id}: the prediction does not break ${rule}`);
    if (given !== 'unresolved') errors.push(...rowErrors(trace, observed, trace.id));
    const right = classify(rule, trace, observed);
    if (given !== right) errors.push(`${trace.id}: the class is "${given}", but the replay says "${right}"`);
  }

  for (const planned of CONTROLS) {
    const control = controls.find(({ mutant }) => mutant === planned.mutant);
    if (!control) {
      errors.push(`the control ${planned.mutant} is missing`);
      continue;
    }
    const { profile, rule, model, trace, observed, healthy } = control;
    if (profile !== planned.profile || rule !== planned.rule) errors.push(`${trace.id}: the control must break ${planned.rule} in ${planned.profile}`);
    if (model.faulty !== 'violated' || model.healthy !== 'proved') errors.push(`${trace.id}: the model says ${model.faulty} with the defect and ${model.healthy} without it`);
    errors.push(...rowErrors(trace, observed, trace.id));
    if (observed && classify(rule, trace, observed) !== 'confirmed') errors.push(`${trace.id}: the faulty replay does not break ${rule} as predicted`);
    if (healthy.expect.rules.length > 0) errors.push(`${healthy.id}: the healthy replay breaks ${healthy.expect.rules.join(', ')}`);
    if (!same(healthy.actions, trace.actions.slice(0, healthy.actions.length))) errors.push(`${healthy.id}: another schedule than ${trace.id}`);
  }
  if (controls.length !== CONTROLS.length) errors.push(`${controls.length} controls instead of ${CONTROLS.length}`);

  for (const profile of profiles) {
    const own = samples.filter((sample) => sample.profile === profile);
    if (own.length !== samplesPerProfile) errors.push(`${own.length} samples of the profile ${profile} instead of ${samplesPerProfile}`);
  }
  for (const { profile, trace, observed } of samples) {
    if (!profiles.includes(profile)) errors.push(`${trace.id}: unknown profile ${profile}`);
    if (trace.expect.rules.length > 0) errors.push(`${trace.id}: a sample breaks no rule`);
    if (observed === AS_PREDICTED) continue;
    errors.push(...rowErrors(trace, observed, trace.id));
    if (observed && asPredicted(trace, observed)) errors.push(`${trace.id}: the row equals its prediction, so it is no difference`);
  }
  if (!same(file.counts, countsOf(file))) errors.push('the counts are not those of the rows');
  return errors;
}

/** Every trace of witnesses.json as a job for the replay, with the row that was recorded for it. */
export function witnessJobs({ violations, controls, samples }) {
  const job = (trace, defect, observed) => ({ trace, defect, saved: observed === AS_PREDICTED ? { ...trace.expect, divergence: null } : observed });
  return [
    ...violations.map(({ trace, observed }) => job(trace, 'none', observed)),
    ...controls.flatMap(({ mutant, trace, observed, healthy }) => [job(trace, mutant, observed), job(healthy, 'none', AS_PREDICTED)]),
    ...samples.map(({ trace, observed }) => job(trace, 'none', observed)),
  ];
}
