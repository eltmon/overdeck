/**
 * PAN-7965: negative controls and the classification of witnesses.
 *
 * A control is one deliberate defect, planted in the model and, separately, in
 * the fake terminal. It proves that the pipeline can see a fault. It is never a
 * finding about the product: the delivery code itself is not changed.
 */
import { traceErrors } from './scenarios.mjs';

/** Each defect with the rule it must break in a space where the unmodified protocol holds. */
export const CONTROLS = Object.freeze([
  { mutant: 'terminal-guard-disabled', rule: 'duplicate-confirmed', change: 'No guard and no claim check sees the terminal marker.' },
  { mutant: 'poison-trusted', rule: 'provisional-success', change: 'The poison marker always reads as unset.' },
  { mutant: 'target-change-ignored', rule: 'stray-enter-after-replacement', change: 'The pane process id never changes.' },
]);

export const CLASSES = Object.freeze(['confirmed-implementation-defect', 'harness-gap', 'model-only-defect', 'unresolved']);

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sorted = (record) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

/** Whether the real code did what the model predicted: the same events, in order, and the same end state. */
export function predictionHolds(trace, row) {
  return row.divergence === null && same(row.events, trace.expect.events) && same(sorted(row.post), sorted(trace.expect.post));
}

/** Whether a replay row shows the broken rule. */
export function showsRule(rule, row) {
  return rule === 'no-recovery' ? row.recovers === false : row.violations.includes(rule);
}

/** Sort one witness by what the real functions did. Nothing counts as confirmed without that replay. */
export function classify(rule, trace, row) {
  if (!row) return { classification: 'unresolved', reason: 'The trace was not replayed.' };
  if (row.divergence) return { classification: 'harness-gap', reason: `Step ${row.divergence.seq} wants ${row.divergence.wanted}; the real code offers ${row.divergence.offered.join(', ') || 'nothing'}.` };
  if (!showsRule(rule, row)) return { classification: 'model-only-defect', reason: 'The real functions ran the whole schedule and the rule held.' };
  if (!predictionHolds(trace, row)) return { classification: 'unresolved', reason: 'The rule broke, but the events or the end state differ from the model.' };
  return { classification: 'confirmed-implementation-defect', reason: 'The unmodified functions broke the rule, with the events and end state that the model predicted.' };
}

/** Every trace with one action less, renumbered: used to show that a witness has no removable step. */
export function shorterTraces(trace) {
  return trace.actions.map((_, skipped) => ({
    ...trace, id: `${trace.id}-without-${skipped + 1}`,
    actions: trace.actions.filter((_action, index) => index !== skipped).map((action, index) => ({ ...action, seq: index + 1 })),
  }));
}

/** What a row must keep to classify it again. */
export function evidence({ steps, events, post, violations, counts, divergence, recovers }) {
  return { steps, events, post, violations, counts, divergence, recovers };
}

/** The violated rules of one replay that its witness was not made for. */
export const alsoBroken = (rule, row) => row.violations.filter((other) => other !== rule);

const tally = (values) => Object.fromEntries([...new Set(values)].sort().map((value) => [value, values.filter((other) => other === value).length]));

/** The whole of witnesses.json, computed from the evidence lines of traces.jsonl.gz. */
export function summarize(lines) {
  const of = (kind) => lines.filter((line) => line.kind === kind);
  const witnesses = of('witness').map(({ rule, profile, faults, minimal, trace, observed, shorter }) => ({
    id: trace.id, rule, profile, faults, minimal, actions: trace.actions.length, ...classify(rule, trace, observed), alsoBroken: alsoBroken(rule, observed), recovers: observed.recovers,
    ...(minimal && { shorterReplays: shorter.length, shorterStillBroken: shorter.filter((entry) => entry.broken).map((entry) => entry.without) }),
  }));
  const controls = of('control').map(({ rule, mutant, change, model, trace, faulty, healthy }) => ({
    id: trace.id, mutant, rule, change, actions: trace.actions.length, model,
    faultyTerminalBreaksRule: showsRule(rule, faulty), faultyMatchesModel: predictionHolds(trace, faulty),
    healthyTerminalBreaksRule: showsRule(rule, healthy), healthyStoppedAt: healthy.divergence?.seq ?? null,
  }));
  const samples = of('sample');
  return {
    schema: 'overdeck.blood-delivery.witnesses/1',
    classes: Object.fromEntries(CLASSES.map((name) => [name, witnesses.filter((entry) => entry.classification === name).length])),
    minimalByRule: tally(witnesses.filter((entry) => entry.minimal).map((entry) => entry.rule)),
    conformance: { samples: samples.length, matching: samples.filter(({ trace, observed }) => predictionHolds(trace, observed)).length },
    controls,
    witnesses,
  };
}

/** Problems in the evidence and in the summary that claims to follow from it. */
export function witnessErrors(file, lines) {
  const errors = [];
  const ids = new Set();
  for (const { trace } of lines) {
    errors.push(...traceErrors(trace).map((error) => `${trace?.id}: ${error}`));
    if (ids.has(trace?.id)) errors.push(`${trace.id}: duplicate id`);
    ids.add(trace?.id);
  }
  if (errors.length > 0) return errors;
  const expected = summarize(lines);
  for (const key of Object.keys(expected)) if (!same(file[key], expected[key])) errors.push(`${key} does not follow from the evidence`);
  for (const { mutant, rule } of CONTROLS) {
    const control = expected.controls.find((entry) => entry.mutant === mutant && entry.rule === rule);
    if (!control) errors.push(`${mutant}: no control`);
    else {
      if (control.model.healthy !== 'proved' || control.model.faulty !== 'violated') errors.push(`${mutant}: the model does not tell the defect from the unmodified protocol`);
      if (!control.faultyTerminalBreaksRule) errors.push(`${mutant}: the faulty terminal does not break ${rule}`);
      if (control.healthyTerminalBreaksRule) errors.push(`${mutant}: the healthy terminal also breaks ${rule}`);
    }
  }
  if (expected.controls.length !== CONTROLS.length) errors.push('the number of controls is wrong');
  return errors;
}

/** Replay everything the model found. `replay` takes jobs and returns one row per job, in order. */
export async function gatherEvidence({ kinds, controls, samples }, toTrace, replay) {
  const witnesses = kinds.map((kind, index) => ({ ...kind, trace: toTrace(kind.line, { id: `${kind.rule}-${index + 1}`, title: `${kind.rule} after ${kind.faults.join(', ') || 'no fault'}` }) }));
  const planted = controls.map((control) => ({ ...control, trace: toTrace(control.line, { id: `control-${control.mutant}`, title: `Planted defect ${control.mutant}`, origin: 'mutation' }) }));
  const shorter = witnesses.filter((entry) => entry.minimal).flatMap((entry) => shorterTraces(entry.trace).map((trace, index) => ({ of: entry.trace.id, rule: entry.rule, without: index + 1, trace })));
  const job = (trace, defect = 'none') => ({ trace, defect });
  const rows = await replay([
    ...witnesses.map((entry) => job(entry.trace)), ...planted.map((entry) => job(entry.trace, entry.mutant)), ...planted.map((entry) => job(entry.trace)),
    ...samples.map((trace) => job(trace)), ...shorter.map((entry) => job(entry.trace)),
  ]);
  const next = () => evidence(rows.shift());
  const observed = witnesses.map(next);
  const faulty = planted.map(next);
  const healthy = planted.map(next);
  const sampled = samples.map(next);
  const reduced = shorter.map((entry) => ({ of: entry.of, without: entry.without, broken: showsRule(entry.rule, next()) }));
  return [
    ...witnesses.map(({ rule, profile, faults, minimal, trace }, index) => ({
      kind: 'witness', rule, profile, faults, minimal, trace, observed: observed[index],
      shorter: reduced.filter((entry) => entry.of === trace.id).map(({ without, broken }) => ({ without, broken })),
    })),
    ...planted.map(({ rule, mutant, healthyVerdict, healthyStates, faultyVerdict, trace }, index) => ({
      kind: 'control', rule, mutant, change: CONTROLS.find((entry) => entry.mutant === mutant).change,
      model: { healthy: healthyVerdict, healthyStates, faulty: faultyVerdict }, trace, faulty: faulty[index], healthy: healthy[index],
    })),
    ...samples.map((trace, index) => ({ kind: 'sample', trace, observed: sampled[index] })),
  ];
}
