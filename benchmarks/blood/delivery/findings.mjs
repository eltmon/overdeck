/**
 * PAN-8104: what one replay of a trace says about the current delivery code.
 *
 * Nothing here trusts a row by its position, and nothing counts as repaired
 * unless the whole schedule ran, every caller ended as the trace says it must,
 * and the same replay proved that the harness still sees planted faults.
 */
import { stripVTControlCharacters } from 'node:util';

import { matches, ROWS_MARK } from './fake-tmux.ts';
import { CONTROLS, predictionHolds, showsRule } from './mutations.mjs';
import { runReplay, sha256 } from './run.mjs';
import { FRESH, SCENARIOS, traceErrors } from './scenarios.mjs';

/** The shortest traces of docs/research/blood-delivery.md, in its order. */
export const MINIMAL_IDS = Object.freeze([
  'duplicate-confirmed-2', 'duplicate-confirmed-5', 'duplicate-confirmed-8', 'provisional-success-11',
  'duplicate-live-105', 'duplicate-live-108', 'duplicate-live-110', 'duplicate-live-114',
  'stray-enter-143', 'enter-into-unobserved-menu-163', 'false-success-250',
]);

/** The evidence of the pilot. These files are history: no mode of this check writes them. */
export const EVIDENCE_SHA256 = Object.freeze({
  'traces.jsonl.gz': '55b3b083eb77c09bea383b7d05c91a0d104274513cf022113a8320bd30b979cb',
  'witnesses.json': '077f6094aaed9a9b77990ae405f06dc8fe1e1a099af404401f0f9d4ac6662243',
  'results.json': '43bc41eceab8af291c67671eff6b90e8e3e7461392a4e557c809da602922831f',
  'baseline.json': '4acdf5686c8efe17a4f7ec7c6f7e1c23b79ae78fbfcc629478b464204e0de5c0',
  'inventory.json': 'b036c5f9e391e64666053689bb41c2aaafe767b70d36c9f1d393e298ea0842a1',
});

/** How often a batch may start again after a trace that ended it. */
export const MAX_RETRIES = 10;

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** The identity of a finding: its rule, its start and its schedule, and no id, title, profile or time. */
export function traceKey(rule, trace) {
  return sha256(JSON.stringify([
    rule, Object.keys(FRESH).map((marker) => trace.initial[marker]),
    trace.actions.map(({ actor, op, outcome }) => [actor, op, outcome ?? null]),
  ]));
}

/** The 11 archived cases. Throws when the archive, its summary and the list above do not name the same ones. */
export function minimalCases(lines, summary) {
  const cases = lines.filter((line) => line.kind === 'witness' && line.minimal);
  const ids = cases.map((line) => line.trace.id);
  const expected = [...MINIMAL_IDS].sort();
  if (!same([...ids].sort(), expected)) throw new Error(`The archive must hold exactly the ${MINIMAL_IDS.length} minimal cases; it holds: ${ids.join(', ') || 'none'}.`);
  const summarized = summary.witnesses.filter((entry) => entry.minimal).map((entry) => entry.id);
  if (!same(summarized.sort(), expected)) throw new Error('witnesses.json names other minimal cases than the archive.');
  return cases;
}

/** Callers whose result the trace predicts and the replay does not have. */
function callersWithoutResult(trace, row) {
  const ended = (events) => new Set(events.filter((event) => event.type === 'result').map((event) => event.actor));
  const now = ended(row.events);
  return [...ended(trace.expect.events)].filter((actor) => !now.has(actor));
}

/**
 * The verdict on one trace; the first step that applies wins. `outcome` is what
 * `replayJobs` returned for it: `{ row }` or `{ problem }`.
 */
export function judge(rule, trace, outcome, health) {
  const verdict = (name, reason, sameOutcome = null) => ({ verdict: name, reason, sameOutcome });
  if (outcome?.problem) return verdict('inconclusive', `${outcome.problem.kind}: ${outcome.problem.detail}`);
  const errors = traceErrors(trace);
  if (errors.length > 0) return verdict('inconclusive', `invalid-trace: ${errors.join('; ')}`);
  const row = outcome?.row;
  if (!row) return verdict('inconclusive', 'missing-row: the replay has no row for this trace');
  if (row.id !== trace.id) return verdict('inconclusive', `wrong-row: the row belongs to ${row.id}`);
  const sameOutcome = predictionHolds(trace, row);
  if (!Array.isArray(row.unmetRequirements)) return verdict('inconclusive', 'unmet-precondition: the row does not say whether its preconditions held', sameOutcome);
  if (row.unmetRequirements.length > 0) return verdict('inconclusive', `unmet-precondition: before step ${row.unmetRequirements.join(', ')}`, sameOutcome);
  const { divergence } = row;
  const leaves = divergence && `step ${divergence.seq} wants ${divergence.wanted}; the real code offers ${divergence.offered.join(', ') || 'nothing'}`;
  if (showsRule(rule, row)) {
    const reason = sameOutcome ? 'the rule broke, with the events and end state of the trace' : 'the rule broke, but the events or the end state differ from the trace';
    return verdict('still-present', leaves ? `${reason}; ${leaves}` : reason, sameOutcome);
  }
  if (divergence) return verdict('diverged', leaves, sameOutcome);
  if (row.steps !== trace.actions.length) return verdict('inconclusive', `incomplete: ${row.steps} of ${trace.actions.length} steps ran`, sameOutcome);
  const waiting = callersWithoutResult(trace, row);
  if (waiting.length > 0) return verdict('inconclusive', `incomplete: caller ${waiting.join(' and ')} has no result yet`, sameOutcome);
  if (rule === 'no-recovery' && row.recovers === null) return verdict('inconclusive', 'incomplete: nobody tried to recover the key', sameOutcome);
  if (!health?.ok) return verdict('inconclusive', 'harness-drift: the harness did not prove itself in this replay', sameOutcome);
  return verdict('no-longer-reproduced', 'the whole schedule ran and did not break the rule', sameOutcome);
}

/** Why a scenario row is not what its scenario expects; the same checks as the replay test. */
function scenarioProblem(scenario, row) {
  if (!row) return 'has no row';
  if (row.id !== scenario.id) return `has the row of ${row.id}`;
  if (row.divergence) return `diverges at step ${row.divergence.seq}`;
  if (row.unmetRequirements.length > 0) return `misses a precondition before step ${row.unmetRequirements.join(', ')}`;
  if (row.steps !== scenario.actions.length) return 'stopped early';
  if (!same(row.events, scenario.expect.events)) return 'has other events';
  if (!matches(row.post, scenario.expect.post)) return 'has another end state';
  if (row.violations.length > 0) return `breaks ${row.violations.join(', ')}`;
  return null;
}

/**
 * Whether the fake terminal still tells right from wrong. `controls` holds each
 * planted defect with its outcome on the faulty and on the healthy terminal.
 */
export function healthOf(scenarioRows, controls) {
  const details = [];
  if (scenarioRows.length !== SCENARIOS.length) details.push(`${scenarioRows.length} scenario rows instead of ${SCENARIOS.length}`);
  const wrong = SCENARIOS.map((scenario) => [scenario.id, scenarioProblem(scenario, scenarioRows.find((row) => row.id === scenario.id))]).filter(([, problem]) => problem);
  details.push(...wrong.map(([id, problem]) => `scenario ${id} ${problem}`));
  const seen = CONTROLS.map(({ mutant, rule }) => {
    const control = controls.find((entry) => entry.mutant === mutant && entry.rule === rule);
    const breaks = (outcome) => (outcome?.row && outcome.row.unmetRequirements.length === 0 ? showsRule(rule, outcome.row) : null);
    const result = { mutant, rule, faulty: breaks(control?.faulty), healthy: breaks(control?.healthy) };
    if (result.faulty !== true) details.push(`control ${mutant} is not seen on the faulty terminal`);
    if (result.healthy !== false) details.push(`control ${mutant} ${result.healthy ? 'also breaks its rule' : 'has no usable row'} on the healthy terminal`);
    return result;
  });
  return { ok: details.length === 0, scenarios: SCENARIOS.length - wrong.length, controls: seen, details };
}

/** Split the rows of one replay. Both the scenarios and the jobs keep their order. */
function split(rows) {
  const scenarioIds = new Set(SCENARIOS.map((scenario) => scenario.id));
  return { scenarios: rows.filter((row) => scenarioIds.has(row?.id)), jobs: rows.filter((row) => !scenarioIds.has(row?.id)) };
}

/** The rows that a failed run printed before it ended, or null. `runReplay` keeps its output in the message. */
function rowsOfFailure(message) {
  const line = message.split('\n').find((text) => text.includes(ROWS_MARK));
  if (!line) return null;
  try {
    const rows = JSON.parse(line.slice(line.indexOf(ROWS_MARK) + ROWS_MARK.length));
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/** The error that ended the job test, from the output of Vitest. */
function errorOfJob(message) {
  const lines = stripVTControlCharacters(message).split('\n').map((line) => line.trim());
  const failed = lines.findLastIndex((line) => line.startsWith('FAIL') && line.endsWith('replays every trace'));
  return (failed >= 0 && lines.slice(failed + 1).find((line) => line && !line.startsWith('FAIL'))) || 'the replay ended at this trace';
}

/**
 * Replay jobs (`{ trace, defect }`) and return one checked outcome per job, in
 * order, with the scenario rows of the first run. A trace that ends the batch
 * costs only its own verdict: the jobs after it run again.
 */
export async function replayJobs(scratch, jobs, run = runReplay) {
  const outcomes = new Array(jobs.length).fill(null);
  const seen = new Set();
  let waiting = [];
  for (const [index, { trace, defect }] of jobs.entries()) {
    const errors = traceErrors(trace);
    const name = `${defect}/${trace?.id}`;
    if (seen.has(name)) errors.push('duplicate id');
    seen.add(name);
    if (errors.length > 0) outcomes[index] = { problem: { kind: 'invalid-trace', detail: errors.join('; ') } };
    else waiting.push(index);
  }
  let scenarios = null;
  const close = (indexes, kind, detail) => { for (const index of indexes) outcomes[index] = { problem: { kind, detail } }; };
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    let rows;
    let failure = null;
    try {
      ({ rows } = await run(scratch, waiting.map((index) => jobs[index])));
    } catch (error) {
      failure = error.message;
      rows = rowsOfFailure(failure);
    }
    if (!rows) {
      close(waiting, 'not-run', `the replay printed no rows: ${stripVTControlCharacters(failure).split('\n').filter((line) => line.trim()).slice(0, 3).join(' ')}`);
      break;
    }
    const parts = split(rows);
    scenarios ??= parts.scenarios;
    const wanted = SCENARIOS.length + waiting.length;
    // Only a failed run may have fewer rows. With any other count nobody knows which row is missing, so none is used.
    if (parts.jobs.length > waiting.length || (failure === null && rows.length !== wanted)) {
      close(waiting, 'wrong-row-count', `the replay has ${rows.length} rows instead of ${wanted}`);
      break;
    }
    for (const [position, row] of parts.jobs.entries()) {
      const { id } = jobs[waiting[position]].trace;
      outcomes[waiting[position]] = row.id === id ? { row } : { problem: { kind: 'wrong-row', detail: `the row of ${id} belongs to ${row.id}` } };
    }
    const [ended, ...rest] = waiting.slice(parts.jobs.length);
    if (ended === undefined) break;
    close([ended], 'unhandled-command', errorOfJob(failure));
    waiting = rest;
    if (rest.length === 0) break;
    if (attempt === MAX_RETRIES) close(rest, 'not-run', `the batch ended ${MAX_RETRIES + 1} times`);
  }
  return { scenarios: scenarios ?? [], outcomes };
}

/** One entry of `findings` in a result file, from the checked outcome of its replay. */
export function finding({ id, rule, trace, outcome, health, coverage }) {
  return { id, rule, key: traceKey(rule, trace), ...judge(rule, trace, outcome, health), coverage, trace, observed: outcome?.row ?? null };
}

/** Every rule that a row breaks, also the ones that its trace was not made for. */
const brokenRules = (row) => [...row.violations, ...(row.recovers === false ? ['no-recovery'] : [])];

/**
 * What the pilot has seen: one entry per rule that an archived witness or sampled path breaks, by key.
 * Only a witness of that very rule gives its id to the entry.
 */
export function archivedFindings(lines) {
  const archive = new Map();
  for (const { kind, rule: target, trace, observed } of lines) {
    if (kind !== 'witness' && kind !== 'sample') continue;
    for (const rule of brokenRules(observed)) {
      const key = traceKey(rule, trace);
      if (rule === target || !archive.has(key)) archive.set(key, { id: rule === target ? trace.id : findingId(rule, key), rule, key, trace });
    }
  }
  return archive;
}

const findingId = (rule, key) => `${rule}-${key.slice(0, 8)}`;

/**
 * Compare replayed fresh traces with the archive. `fresh` holds `{ rule, trace, outcome }`; a sampled path has
 * no rule of its own. `missing` are the archived findings whose schedule nobody explored again: they
 * are not repaired, they only have no fresh evidence.
 */
export function compareFindings(fresh, archive, health) {
  const schedule = (trace) => traceKey('', trace);
  const archivedRules = new Map();
  for (const { rule, trace } of archive.values()) archivedRules.set(schedule(trace), [...(archivedRules.get(schedule(trace)) ?? []), rule]);
  const found = new Map();
  for (const { rule: target, trace, outcome } of fresh) {
    const rules = [...(target ? [target] : []), ...(outcome?.row ? brokenRules(outcome.row) : []), ...(archivedRules.get(schedule(trace)) ?? [])];
    for (const rule of new Set(rules)) {
      const key = traceKey(rule, trace);
      if (found.has(key)) continue;
      const known = archive.get(key);
      const entry = finding({ id: known?.id ?? findingId(rule, key), rule, trace, outcome, health, coverage: 'explored' });
      if (!known && entry.verdict === 'still-present') entry.verdict = 'added';
      if (!known && entry.verdict === 'no-longer-reproduced') Object.assign(entry, { verdict: 'model-only', reason: 'the model breaks the rule; the real code ran the whole schedule and did not' });
      found.set(key, entry);
    }
  }
  const findings = [...found.values()];
  const added = findings.filter((entry) => entry.verdict === 'added').sort((a, b) => a.trace.actions.length - b.trace.actions.length);
  return { findings: [...added, ...findings.filter((entry) => entry.verdict !== 'added')], missing: [...archive.values()].filter((entry) => !found.has(entry.key)) };
}

/** The steps that a finding does not need, from the outcomes of `shorterTraces`, in order. */
export function removableSteps(rule, outcomes) {
  return outcomes.flatMap(({ row }, index) => (row && row.unmetRequirements.length === 0 && showsRule(rule, row) ? [index + 1] : []));
}
