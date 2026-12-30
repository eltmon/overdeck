/**
 * PAN-8104: the advisory check of keyed tmux delivery.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- \
 *     node --import tsx benchmarks/blood/delivery/advisory.mjs MODE [--out DIR]
 *
 * A mode exits 0 whenever it wrote its result file, also when rules are broken:
 * read the file, not the exit code. It never writes into the repository.
 */
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { EVIDENCE_SHA256, healthOf, judge, minimalCases, replayJobs, traceKey } from './findings.mjs';
import { CONTROLS } from './mutations.mjs';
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

/** One entry of `findings`, from the checked outcome of its replay. */
export function finding({ id, rule, trace, outcome, health, coverage }) {
  return { id, rule, key: traceKey(rule, trace), ...judge(rule, trace, outcome, health), coverage, trace, observed: outcome?.row ?? null };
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

/** Add the problems that every replay can have: a harness that fails its own checks, and jobs without a usable row. */
export function recordReplay(run, health, jobs, outcomes) {
  run.result.health = health;
  if (!health.ok) run.problem('harness-drift', `the fake may be wrong: ${health.details.join('; ')}`);
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.problem) run.problem(outcome.problem.kind, `${jobs[index].trace?.id}: ${outcome.problem.detail}`);
  }
}

/** Replay the 11 minimal cases and the planted controls. Needs no compiler and no network. */
MODES.cases = {
  options: ['out'],
  gated: true,
  async run(run, _options, scratch) {
    await run.phase('archive');
    for (const name of await changedEvidence()) run.problem('archive-changed', `${name} does not have the bytes of the pilot`);
    const lines = await readEvidence();
    const cases = minimalCases(lines, await readJson('witnesses.json'));
    const controls = CONTROLS.map(({ mutant, rule }) => {
      const line = lines.find((entry) => entry.kind === 'control' && entry.mutant === mutant && entry.rule === rule);
      if (!line) throw new Error(`The archive has no control ${mutant}.`);
      return { mutant, rule, trace: line.trace };
    });
    await run.phase('replay');
    const jobs = [
      ...cases.map(({ trace }) => ({ trace, defect: 'none' })),
      ...controls.map(({ trace, mutant }) => ({ trace, defect: mutant })),
      ...controls.map(({ trace }) => ({ trace, defect: 'none' })),
    ];
    const { scenarios, outcomes } = await replayJobs(scratch, jobs);
    await run.phase('judge');
    const health = healthOf(scenarios, controls.map((control, index) => ({
      ...control, faulty: outcomes[cases.length + index], healthy: outcomes[cases.length + controls.length + index],
    })));
    recordReplay(run, health, jobs, outcomes);
    run.result.findings = cases.map(({ rule, trace }, index) => finding({ id: trace.id, rule, trace, outcome: outcomes[index], health, coverage: 'archived' }));
  },
};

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
    await work(run, options, scratch, out);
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
