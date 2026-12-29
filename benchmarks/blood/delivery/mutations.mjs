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

/** Problems in witnesses.json. Counts, classes and controls are recomputed from the recorded rows. */
export function witnessErrors(file) {
  const errors = [];
  const ids = new Set();
  for (const entry of [...file.witnesses, ...file.controls]) {
    errors.push(...traceErrors(entry.trace).map((error) => `${entry.trace?.id}: ${error}`));
    if (ids.has(entry.trace?.id)) errors.push(`${entry.trace.id}: duplicate id`);
    ids.add(entry.trace?.id);
  }
  for (const { rule, trace, observed, classification, reason } of file.witnesses) {
    const expected = classify(rule, trace, observed);
    if (classification !== expected.classification || reason !== expected.reason) errors.push(`${trace.id}: recorded as ${classification}, but the evidence says ${expected.classification}`);
  }
  for (const { mutant, rule } of CONTROLS) {
    const control = file.controls.find((entry) => entry.mutant === mutant);
    if (!control) errors.push(`${mutant}: no control`);
    else if (control.rule !== rule || !showsRule(rule, control.faulty)) errors.push(`${mutant}: the faulty terminal does not break ${rule}`);
    else if (showsRule(rule, control.healthy)) errors.push(`${mutant}: the healthy terminal also breaks ${rule}`);
  }
  if (file.controls.length !== CONTROLS.length) errors.push('the number of controls is wrong');
  return errors;
}
