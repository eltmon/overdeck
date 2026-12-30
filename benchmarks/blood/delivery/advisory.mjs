/**
 * PAN-8104: the advisory check of keyed tmux delivery.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- \
 *     node --import tsx benchmarks/blood/delivery/advisory.mjs MODE [--out DIR] [--toolchain ARCHIVE]
 *
 * A mode exits 0 whenever it wrote its result file, also when rules are broken:
 * read the file, not the exit code. It never writes into the repository.
 */
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildModel, conclusion, exploreAll, plannedRuns, PROFILES, toTrace } from './explore.mjs';
import { archivedFindings, compareFindings, EVIDENCE_SHA256, finding, healthOf, minimalCases, removableSteps, replayJobs } from './findings.mjs';
import { CONTROLS, gatherEvidence, predictionHolds, shorterTraces, showsRule } from './mutations.mjs';
import { createScratch, PILOT_DIR, readEvidence, readJson, REPO_ROOT, sha256 } from './run.mjs';

export const SCHEMA = 'overdeck.blood-delivery.advisory/1';

/** A wrong call or a missing admission: exit 2, and no result file. */
export class UsageError extends Error {}

const MODES = {};

/**
 * The result file of one mode. It exists from the first moment and says
 * "inconclusive" with the phase it is in, so a killed run leaves a true file.
 */
export async function openResult(out, mode) {
  const file = join(out, `${mode}.json`);
  const result = { schema: SCHEMA, mode, status: 'inconclusive', phase: 'start', problems: [], findings: [] };
  const write = async () => {
    await writeFile(`${file}.new`, `${JSON.stringify(result, null, 1)}\n`);
    await rename(`${file}.new`, file);
  };
  await write();
  return {
    result,
    out,
    problem: (kind, detail) => { result.problems.push({ kind, detail }); },
    phase: async (name) => { result.phase = name; await write(); },
    /** Complete only when nothing went wrong and every finding has a real verdict. */
    finish: async () => {
      result.phase = 'done';
      if (result.problems.length === 0 && result.findings.every((finding) => finding.verdict !== 'inconclusive')) result.status = 'complete';
      await write();
    },
  };
}

/** The evidence files that no longer have the bytes of the pilot. */
export async function changedEvidence(directory = PILOT_DIR) {
  const changed = [];
  for (const [name, hash] of Object.entries(EVIDENCE_SHA256)) {
    const data = await readFile(join(directory, name)).catch(() => null);
    if (data === null || sha256(data) !== hash) changed.push(name);
  }
  return changed;
}

/** The planted controls of the archive, in the order of `CONTROLS`. */
function archivedControls(lines) {
  return CONTROLS.map(({ mutant, rule }) => {
    const line = lines.find((entry) => entry.kind === 'control' && entry.mutant === mutant && entry.rule === rule);
    if (!line) throw new Error(`The archive has no control ${mutant}.`);
    return { mutant, rule, trace: { ...line.trace, id: `archived-${line.trace.id}` } };
  });
}

/**
 * Replay jobs together with the archived controls, so that the same replay
 * proves the harness. Records a harness that fails its own checks, and one
 * problem for each kind of job without a usable row.
 */
export async function replayChecked(run, scratch, jobs, controls, replay = replayJobs) {
  const all = [
    ...jobs, ...controls.map(({ trace, mutant }) => ({ trace, defect: mutant })), ...controls.map(({ trace }) => ({ trace, defect: 'none' })),
  ];
  const { scenarios, outcomes } = await replay(scratch, all);
  const health = healthOf(scenarios, controls.map((control, index) => ({
    ...control, faulty: outcomes[jobs.length + index], healthy: outcomes[jobs.length + controls.length + index],
  })));
  if (!health.ok) run.problem('harness-drift', `the fake may be wrong: ${health.details.join('; ')}`);
  const unusable = outcomes.flatMap(({ problem }, index) => (problem ? [{ ...problem, id: all[index].trace?.id }] : []));
  for (const kind of new Set(unusable.map((entry) => entry.kind))) {
    const own = unusable.filter((entry) => entry.kind === kind);
    run.problem(kind, `${own.length} of ${all.length} traces (${own.slice(0, 5).map((entry) => entry.id).join(', ')}${own.length > 5 ? ', ...' : ''}): ${own[0].detail}`);
  }
  return { outcomes: outcomes.slice(0, jobs.length), health };
}

/** Check the archive by its bytes, then read it. */
async function openArchive(run) {
  for (const name of await changedEvidence()) run.problem('archive-changed', `${name} does not have the bytes of the pilot`);
  return readEvidence();
}

/** Replay the 11 minimal cases and the planted controls. Needs no compiler and no network. */
MODES.cases = {
  options: ['out'],
  gated: true,
  async run(run, _options, scratch) {
    await run.phase('archive');
    const lines = await openArchive(run);
    const cases = minimalCases(lines, await readJson('witnesses.json'));
    await run.phase('replay');
    const { outcomes, health } = await replayChecked(run, scratch, cases.map(({ trace }) => ({ trace, defect: 'none' })), archivedControls(lines));
    run.result.health = health;
    run.result.findings = cases.map(({ rule, trace }, index) => finding({ id: trace.id, rule, trace, outcome: outcomes[index], health, coverage: 'archived' }));
  },
};

const SAMPLES_PER_PROFILE = 40;
/** For how many added findings the report also looks for steps that can go. */
const SHORTENED = 10;
const WALK_PROBLEMS = { deadline: 'walk-timeout', memory: 'walk-memory' };

/** Every problem of an exploration that shows before the replay. */
export function explorationProblems({ runs, kinds, controls, samples, budgetProbe }) {
  const problems = [];
  const add = (kind, names) => { if (names.length > 0) problems.push({ kind, detail: names.join(', ') }); };
  const stopped = runs.filter((run) => conclusion(run) === 'inconclusive' && !isCapped(run));
  for (const kind of new Set(stopped.map((run) => WALK_PROBLEMS[run.aborted] ?? 'walk-unknown'))) {
    add(kind, stopped.filter((run) => (WALK_PROBLEMS[run.aborted] ?? 'walk-unknown') === kind).map((run) => run.id));
  }
  add('walk-missing', plannedRuns().map((plan) => plan.id).filter((id) => !runs.some((run) => run.id === id)));
  add('not-deterministic', runs.filter((run) => !run.deterministic).map((run) => run.id));
  add('missing-witness', [...new Set(runs.filter((run) => conclusion(run) === 'violated' && !kinds.some((kind) => kind.rule === run.rule)).map((run) => run.rule))]);
  add('control-not-seen', CONTROLS.filter(({ mutant }) => !controls.some((control) => control.mutant === mutant && control.line && control.healthyVerdict === 'proved' && control.faultyVerdict === 'violated'))
    .map(({ mutant }) => `${mutant} in the model`));
  const sampled = (name) => samples.filter((trace) => trace.id.replace(/-\d+$/, '') === `sample-${name}`).length;
  add('missing-samples', Object.keys(PROFILES).filter((name) => sampled(name) !== SAMPLES_PER_PROFILE).map((name) => `${name} has ${sampled(name)} of ${SAMPLES_PER_PROFILE}`));
  if (budgetProbe?.conclusion !== 'inconclusive') add('probe', ['a walk of 20 states claimed a result']);
  return problems;
}

/** A walk that used up its states. That is a known limit of the pilot, so it is listed and is no problem. */
const isCapped = (run) => !run.aborted && run.reason === 'max-states';

/** `evidence()` of the pilot reads every row, so a job without one gets this. Its verdict comes from the outcome. */
const PLACEHOLDER = { steps: 0, events: [], post: {}, violations: [], counts: {}, divergence: { seq: 0, wanted: 'a replay', offered: [] }, recovers: null };

/**
 * Build and explore the model, replay everything it found, and compare that with the archive. Writes
 * nothing but the result file. `steps` are the parts that need a compiler or a replay.
 */
export async function explore(run, { toolchain }, scratch, steps = { buildModel, exploreAll, replayJobs }) {
  const { result } = run;
  await run.phase('build');
  const lines = await openArchive(run);
  const recorded = await readJson('results.json');
  let started = performance.now();
  const lap = () => { const ms = Math.round(performance.now() - started); started = performance.now(); return ms; };
  const built = await steps.buildModel(toolchain, scratch);
  result.toolchain = built.toolchain;
  result.durations = { buildMs: lap() };

  await run.phase('explore');
  let explored;
  try {
    explored = await steps.exploreAll(built.binary, scratch);
  } catch (error) {
    if (!/20 states claimed/.test(error.message)) throw error;
    return run.problem('probe', error.message);
  }
  result.durations.exploreMs = lap();
  const was = new Map(recorded.runs.map((entry) => [entry.id, entry.conclusion]));
  result.walks = explored.runs.map((walk) => ({
    id: walk.id, conclusion: conclusion(walk), reason: walk.reason, states: walk.states, transitions: walk.transitions,
    wallMs: Math.max(...walk.wallMs), maxRssBytes: Math.max(...walk.maxRssBytes), ...(was.get(walk.id) !== conclusion(walk) && { pilot: was.get(walk.id) ?? 'unknown' }),
  }));
  result.capped = explored.runs.filter(isCapped).map((walk) => walk.id);
  result.probe = explored.budgetProbe;
  for (const { kind, detail } of explorationProblems(explored)) run.problem(kind, detail);

  await run.phase('replay');
  const controls = archivedControls(lines);
  const rows = new Map();
  const name = (trace, defect) => `${defect}/${trace.id}`;
  let health;
  const fresh = await gatherEvidence({ ...explored, controls: explored.controls.filter((control) => control.line) }, toTrace, async (jobs) => {
    const checked = await replayChecked(run, scratch, jobs, controls, steps.replayJobs);
    health = checked.health;
    checked.outcomes.forEach((outcome, index) => rows.set(name(jobs[index].trace, jobs[index].defect), outcome));
    return checked.outcomes.map((outcome) => outcome.row ?? PLACEHOLDER);
  });
  result.health = health;
  result.durations.replayMs = lap();
  const outcomeOf = (trace, defect = 'none') => rows.get(name(trace, defect));

  await run.phase('compare');
  const planted = fresh.filter((line) => line.kind === 'control').map(({ mutant, rule, trace }) => {
    const breaks = (defect) => { const row = outcomeOf(trace, defect)?.row; return row ? showsRule(rule, row) : null; };
    return { mutant, rule, faulty: breaks(mutant), healthy: breaks('none') };
  });
  result.controls = planted;
  const unseen = planted.filter((control) => control.faulty !== true || control.healthy !== false);
  if (unseen.length > 0) run.problem('control-not-seen', unseen.map((control) => `${control.mutant} in the replay`).join(', '));
  const samples = fresh.filter((line) => line.kind === 'sample');
  const differs = samples.filter(({ trace }) => { const row = outcomeOf(trace)?.row; return !row || row.unmetRequirements.length > 0 || !predictionHolds(trace, row); });
  result.conformance = { samples: samples.length, matching: samples.length - differs.length };
  if (differs.length > 0) run.problem('conformance', `the real code does not follow ${differs.length} of ${samples.length} sampled paths: ${differs.map(({ trace }) => trace.id).join(', ')}`);

  const { findings, missing } = compareFindings(fresh.filter((line) => line.kind !== 'control').map(({ rule, trace }) => ({ rule: rule ?? null, trace, outcome: outcomeOf(trace) })), archivedFindings(lines), health);
  result.findings = findings;

  // Archived findings that nobody explored again get a verdict of their own; the shortest new ones are checked for steps that can go.
  const again = [...new Map(missing.map(({ trace }) => [trace.id, trace])).values()];
  const shortened = findings.filter((entry) => entry.verdict === 'added').slice(0, SHORTENED)
    .map((entry) => ({ entry, traces: shorterTraces({ ...entry.trace, id: entry.id }).filter((trace) => trace.actions.length > 0) }));
  if (again.length + shortened.length === 0) return undefined;
  await run.phase('archive-replay');
  const second = await replayChecked(run, scratch, [...again, ...shortened.flatMap(({ traces }) => traces)].map((trace) => ({ trace, defect: 'none' })), controls, steps.replayJobs);
  findings.push(...missing.map(({ id, rule, trace }) => finding({ id, rule, trace, outcome: second.outcomes[again.findIndex((entry) => entry.id === trace.id)], health: second.health, coverage: 'not-explored' })));
  let next = again.length;
  for (const { entry, traces } of shortened) {
    const removable = removableSteps(entry.rule, second.outcomes.slice(next, next + traces.length));
    next += traces.length;
    if (removable.length > 0) entry.reason += `; a shorter version also breaks the rule: leave out step ${removable.join(' or ')}`;
  }
  result.durations.archiveReplayMs = lap();
  return undefined;
}

MODES.explore = { options: ['out', 'toolchain'], gated: true, run: explore };

const overdeckHome = () => process.env.OVERDECK_HOME ?? join(homedir(), '.overdeck');
const isInside = (folder, path) => { const way = relative(folder, path); return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)); };

/** Create the output folder. It may not be in the repository, also not through a symlink. */
export async function openOut(requested) {
  const out = resolve(requested ?? join(overdeckHome(), 'tmp', 'blood-delivery', 'advisory'));
  let known = out;
  let real;
  while (!(real = await realpath(known).catch(() => null))) known = dirname(known);
  if (isInside(REPO_ROOT, out) || isInside(await realpath(REPO_ROOT), join(real, relative(known, out)))) throw new UsageError('--out must be a folder outside the repository.');
  await mkdir(out, { recursive: true, mode: 0o700 });
  return out;
}

/** Whether this process may do heavy work now; the same rule as scripts/gate-admitted.mjs. */
export const admitted = (env) => Boolean(env.CI) || env.OVERDECK_GATE_ADMISSION === '0' || env.OVERDECK_GATE_ADMITTED === '1';

export function parseArgs(argv, modes = MODES) {
  const [mode, ...rest] = argv;
  if (!Object.hasOwn(modes, mode ?? '')) throw new UsageError(`Unknown mode "${mode ?? ''}". Use one of: ${Object.keys(modes).join(', ')}.`);
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^--/, '');
    if (!rest[index].startsWith('--') || !modes[mode].options.includes(name) || rest[index + 1] === undefined) throw new UsageError(`Unknown or incomplete option "${rest[index]}" of the mode ${mode}.`);
    options[name] = rest[index + 1];
  }
  return { mode, options };
}

const tally = (values) => Object.fromEntries([...new Set(values)].sort().map((value) => [value, values.filter((other) => other === value).length]));

async function main() {
  const { mode, options } = parseArgs(process.argv.slice(2));
  const { gated, run: work } = MODES[mode];
  if (gated && !admitted(process.env)) throw new UsageError(`Not admitted. Run this mode through: node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx benchmarks/blood/delivery/advisory.mjs ${mode}`);
  const out = await openOut(options.out);
  const run = await openResult(out, mode);
  let scratch = null;
  try {
    scratch = await createScratch();
    await work(run, options, scratch);
  } catch (error) {
    run.problem('setup', `in the phase ${run.result.phase}: ${error.message}`);
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
  await run.finish();
  const { status, problems, findings } = run.result;
  process.stdout.write(`${JSON.stringify({ file: join(out, `${mode}.json`), status, verdicts: tally(findings.map((entry) => entry.verdict)), problems }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Not awaited here: a mode may import modules that import this one.
  main().catch((error) => {
    process.stderr.write(`blood-delivery advisory: ${error.message}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}
