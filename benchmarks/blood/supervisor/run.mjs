/**
 * PAN-8105: entry point of the keyed supervisor exercise.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- \
 *     node --import tsx benchmarks/blood/supervisor/run.mjs MODE [--scratch DIR] [--toolchain ARCHIVE] [--write]
 *
 * `explore --toolchain ARCHIVE` builds the Blood model, walks its profiles,
 * replays every prediction through the real code and compares the result with
 * the committed files. It writes only to its scratch folder, unless `--write`
 * asks for new committed files.
 *
 * `replay` runs every saved trace through the real caller and the real
 * supervisor. It needs no Blood, writes no tracked file, and touches no agent,
 * terminal, socket or network.
 *
 * `verify` checks the committed files against each other. It needs neither the
 * gate nor a compiler.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { childEnv, createScratch } from '../delivery/run.mjs';
import { compareAll, witnessErrors, witnessJobs } from './classify.mjs';
import { assertTraces } from './trace.mjs';

const exec = promisify(execFile);

export const DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(DIR, '../../..');
const TEST_FILE = 'tests/bench/blood-supervisor-replay.slow.test.ts';

const MODES = {};
const OPTIONS = ['scratch', 'toolchain'];
const FLAGS = ['write'];

export const readJson = async (name) => JSON.parse(await readFile(join(DIR, name), 'utf8'));

/** A new private folder, by default apart from the one of the first exercise. */
export const scratchFolder = (parent) => createScratch(parent ?? join(process.env.OVERDECK_HOME ?? join(homedir(), '.overdeck'), 'tmp', 'blood-supervisor'));

/** Every saved trace with the defect of its transport and the row that was recorded for it. */
export async function savedJobs() {
  const scenarios = await readJson('scenarios.json');
  const jobs = [
    ...scenarios.map((trace) => ({ trace, defect: 'none', saved: { ...trace.expect, divergence: null } })),
    ...witnessJobs(await readJson('witnesses.json')),
  ];
  assertTraces(jobs.map(({ trace }) => trace));
  return jobs;
}

/** Run jobs (`{ trace, defect }`) through the real code; one row for each, in order. */
export async function runReplay(scratch, jobs) {
  const { ROWS_MARK } = await import('./harness.ts');
  const input = join(scratch, 'jobs.json');
  await writeFile(input, JSON.stringify(jobs.map(({ trace, defect }) => ({ trace, defect }))));
  const env = childEnv(scratch, { VITEST_INCLUDE_SLOW: '1', BLOOD_SUPERVISOR_EXPORT: '1', BLOOD_SUPERVISOR_JOBS: input });
  const started = performance.now();
  const { stdout } = await exec(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', TEST_FILE], { cwd: REPO_ROOT, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 })
    .catch((error) => { throw new Error(`The replay failed:\n${error.stdout ?? ''}${error.stderr ?? error.message}`); });
  const line = stdout.split('\n').find((text) => text.includes(ROWS_MARK));
  if (!line) throw new Error('The replay printed no rows.');
  return { rows: JSON.parse(line.slice(line.indexOf(ROWS_MARK) + ROWS_MARK.length)), durationMs: Math.round(performance.now() - started) };
}

/** The parts of a replayed row that differ from what was saved for it. */
export function rowDifferences(saved, row) {
  if (row === undefined) return ['the row is missing'];
  if (JSON.stringify(row.divergence) !== JSON.stringify(saved.divergence)) {
    if (!row.divergence) return ['the real code now follows the whole schedule'];
    return [`step ${row.divergence.seq} wants ${row.divergence.wanted}, but the real code offers ${row.divergence.offered.join(', ') || 'nothing'}`];
  }
  return ['events', 'post', 'probe', 'rules'].filter((part) => JSON.stringify(row[part]) !== JSON.stringify(saved[part])).map((part) => `other ${part}`);
}

/** One line for each trace. A trace that breaks a rule reproduces a violation; it never "passes". */
export function replayReport(jobs, rows) {
  const lines = [];
  const differing = [];
  for (const [index, { trace, defect, saved }] of jobs.entries()) {
    const name = defect === 'none' ? trace.id : `${trace.id} (${defect})`;
    const differences = rowDifferences(saved, rows[index]);
    if (differences.length > 0) differing.push(`${name}: ${differences.join('; ')}`);
    else if (saved.divergence) lines.push(`${name}: stops at step ${saved.divergence.seq}, a known gap between the model and the real code`);
    else if (defect !== 'none') lines.push(`${name}: shows its planted defect (${saved.rules.join(', ')})`);
    else lines.push(saved.rules.length > 0 ? `${name}: reproduces a known violation (${saved.rules.join(', ')})` : `${name}: matches the saved trace`);
  }
  if (rows.length !== jobs.length) differing.push(`${rows.length} rows for ${jobs.length} traces`);
  return { lines, differing };
}

MODES.replay = async ({ scratch }) => {
  const jobs = await savedJobs();
  const { rows, durationMs } = await runReplay(await scratchFolder(scratch), jobs);
  const { lines, differing } = replayReport(jobs, rows);
  process.stdout.write(`${lines.join('\n')}\n`);
  if (differing.length > 0) throw new Error(`${differing.length} of ${jobs.length} traces differ from the saved ones:\n${differing.join('\n')}`);
  const broken = jobs.filter(({ saved }) => saved.rules.length > 0);
  const violationsReproduced = broken.filter(({ defect }) => defect === 'none').length;
  return { traces: jobs.length, violationsReproduced, plantedDefectsShown: broken.length - violationsReproduced, durationMs };
};

/** One entry on each line, so that a change stays readable in a diff. */
export function compactJson(value) {
  const parts = Object.entries(value).map(([key, part]) => `${JSON.stringify(key)}: ${Array.isArray(part) ? `[\n  ${part.map((entry) => JSON.stringify(entry)).join(',\n  ')}\n ]` : JSON.stringify(part)}`);
  return `{\n ${parts.join(',\n ')}\n}\n`;
}

/** What a fresh comparison has that the committed one has not, by trace. */
export function witnessDifferences(committed, fresh) {
  const byId = ({ violations, controls, samples }) => new Map([...violations, ...controls, ...samples].map((entry) => [entry.trace.id, JSON.stringify(entry)]));
  const [old, now] = [byId(committed), byId(fresh)];
  return [...new Set([...old.keys(), ...now.keys()])].filter((id) => old.get(id) !== now.get(id));
}

MODES.explore = async ({ scratch: parent, toolchain: archive, write }) => {
  const { buildModel, exploreAll, exploreControls, PROFILES, SAMPLES_PER_PROFILE, walkLine } = await import('./explore.mjs');
  const scratch = await scratchFolder(parent);
  const { binary, toolchain } = await buildModel(archive, scratch);
  const started = performance.now();
  const explored = await exploreAll(binary, scratch);
  const controls = await exploreControls(binary, scratch);
  const costs = { exploreMs: Math.round(performance.now() - started), replayMs: 0 };
  process.stdout.write(`${explored.walks.map(walkLine).join('\n')}\n`);
  const witnesses = await compareAll(explored, controls, async (jobs) => {
    const { rows, durationMs } = await runReplay(scratch, jobs);
    costs.replayMs += durationMs;
    return rows;
  });
  const exploration = { ...explored, toolchain, costs };
  await writeFile(join(scratch, 'explore.json'), JSON.stringify({ ...exploration, witnesses }, null, 1));
  const profiles = PROFILES.map(({ name }) => name).filter((name) => !explored.skipped.some(({ profile }) => profile === name));
  const errors = witnessErrors(witnesses, { profiles, samplesPerProfile: SAMPLES_PER_PROFILE });
  if (errors.length > 0) throw new Error(`The comparison is not sound:\n${errors.join('\n')}`);
  const { buildResults, readFiles, reportErrors, stablePart, writeReport } = await import('./report.mjs');
  if (write) await writeReport(exploration, witnesses);
  const committed = await readFiles();
  const problems = reportErrors(committed);
  const differing = witnessDifferences(committed.evidence.witnesses, witnesses);
  if (differing.length > 0) problems.push(`witnesses.json differs from the fresh run in ${differing.join(', ')}`);
  const [old, now] = [stablePart(committed.results), stablePart(await buildResults(exploration, { ...committed.evidence, witnesses }))];
  problems.push(...Object.keys(now).filter((key) => JSON.stringify(old[key]) !== JSON.stringify(now[key])).map((key) => `results.json differs from the fresh run in ${key}`));
  if (problems.length > 0) throw new Error(`The committed files do not match. The fresh result is in the scratch folder; --write replaces the committed one.\n${problems.join('\n')}`);
  process.stdout.write('witnesses.json, results.json and the document equal the fresh run\n');
  return { tests: toolchain.tests, costs, budgetProbe: explored.budgetProbe, skipped: explored.skipped, walks: explored.walks.length, ...witnesses.counts };
};

MODES.verify = async () => (await import('./report.mjs')).verify();

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!Object.hasOwn(MODES, mode ?? '')) throw new Error(`Unknown mode "${mode ?? ''}". Use one of: ${Object.keys(MODES).join(', ')}.`);
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^--/, '');
    if (rest[index].startsWith('--') && FLAGS.includes(name)) {
      options[name] = true;
      index -= 1;
      continue;
    }
    if (!rest[index].startsWith('--') || !OPTIONS.includes(name) || rest[index + 1] === undefined) throw new Error(`Unknown or incomplete option "${rest[index]}".`);
    options[name] = rest[index + 1];
  }
  return { mode, options };
}

async function main() {
  const { mode, options } = parseArgs(process.argv.slice(2));
  if (mode !== 'verify' && process.env.OVERDECK_GATE_ADMITTED !== '1') {
    throw new Error(`Not admitted. Run: node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx benchmarks/blood/supervisor/run.mjs ${mode}`);
  }
  process.stdout.write(`${JSON.stringify(await MODES[mode](options), null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Not awaited here: a mode may import this module, and it must finish loading first.
  main().catch((error) => {
    process.stderr.write(`blood-supervisor: ${error.message}\n`);
    process.exitCode = 1;
  });
}
