/**
 * PAN-7965: entry point of the keyed-delivery pilot.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- \
 *     node --import tsx benchmarks/blood/delivery/run.mjs MODE [--scratch DIR] [--toolchain ARCHIVE]
 *
 * Modes load their code on demand, so `baseline` and `verify` need no compiler.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { cpus, homedir, loadavg, release, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

const exec = promisify(execFile);

export const PILOT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(PILOT_DIR, '../../..');
export const BASELINE_COMMIT = '02ec0da2b67904f049e658c1e5aebbb115058f0b';
/** The code a replay runs for real. Its hashes tie every result to one revision. */
export const SUBJECT_FILES = ['src/lib/tmux-dedup.ts', 'src/lib/pane-composer.ts', 'src/lib/pane-choice-menu.ts', 'src/lib/terminal-backends/pane-paste-text.ts'];

const MODES = {};

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const readJson = async (name) => JSON.parse(await readFile(join(PILOT_DIR, name), 'utf8'));

/** Problems in the static inventory, checked against the scenarios it names. */
export function inventoryErrors(inventory, scenarios) {
  const errors = [];
  const ids = new Set(scenarios.map((scenario) => scenario.id));
  const names = new Set();
  const linked = new Set();
  for (const test of inventory.tests) {
    if (typeof test.name !== 'string' || typeof test.path !== 'string' || !Number.isInteger(test.line)) errors.push(`test at line ${test.line} needs a name, a path and a line`);
    if (names.has(test.name)) errors.push(`duplicate test name "${test.name}"`);
    names.add(test.name);
    if (!['inspected', 'replayed'].includes(test.status)) errors.push(`"${test.name}" is neither inspected nor replayed`);
    if (test.scenario === null) {
      if (!test.notReplayed) errors.push(`"${test.name}" has no scenario and no reason`);
      if (test.status === 'replayed') errors.push(`"${test.name}" is marked replayed with no scenario`);
    } else if (!ids.has(test.scenario)) errors.push(`"${test.name}" names the unknown scenario ${test.scenario}`);
    else linked.add(test.scenario);
  }
  for (const id of ids) if (!linked.has(id)) errors.push(`scenario ${id} belongs to no existing test`);
  return errors;
}

/**
 * A new private directory for one run. The parent must be a real directory (no
 * symlink at any level) inside the managed temp root.
 */
export async function createScratch(requested, root = join(process.env.OVERDECK_HOME ?? join(homedir(), '.overdeck'), 'tmp')) {
  const parent = requested ?? join(root, 'blood-delivery');
  if (!isAbsolute(parent)) throw new Error('The scratch directory must be an absolute path.');
  const inside = relative(root, resolve(parent));
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error('The scratch directory must be inside the managed temp directory.');
  let current = await realpath(root);
  for (const part of inside.split(sep)) {
    current = join(current, part);
    await mkdir(current, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('The scratch directory must not contain a symlink or a file.');
  }
  return mkdtemp(join(current, 'run-'));
}

/** The whole environment of a child process: nothing is inherited. */
export function childEnv(home, extra = {}) {
  return { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: home, LANG: 'C.UTF-8', TZ: 'UTC', OVERDECK_GATE_ADMITTED: '1', ...extra };
}

/** Revision, source hashes and machine facts for one run. Holds no paths, host names or user names. */
export async function describeRun() {
  const git = async (...args) => (await exec('git', args, { cwd: REPO_ROOT })).stdout.trim();
  const sources = {};
  for (const file of SUBJECT_FILES) sources[file] = sha256(await readFile(join(REPO_ROOT, file)));
  return {
    recordedAt: new Date().toISOString(),
    head: await git('rev-parse', 'HEAD'),
    baselineCommit: BASELINE_COMMIT,
    subjectsChangedSinceBaseline: (await git('diff', '--name-only', BASELINE_COMMIT, '--', ...SUBJECT_FILES)).split('\n').filter(Boolean),
    dirtyFiles: (await git('status', '--porcelain')).split('\n').filter(Boolean).length,
    sources,
    node: process.version,
    os: `${process.platform} ${release()} ${process.arch}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCpus: cpus().length,
    memoryBytes: totalmem(),
    loadAverage: loadavg(),
  };
}

/** Problems in a recorded baseline: each scenario once, with the outcome it expects, apart from cases nobody ran. */
export function baselineErrors(baseline, inventory, scenarios) {
  const errors = [];
  if (JSON.stringify(baseline.executed.map((row) => row.id)) !== JSON.stringify(scenarios.map((scenario) => scenario.id))) errors.push('the executed rows are not the scenarios, in order');
  for (const row of baseline.executed) {
    const scenario = scenarios.find((entry) => entry.id === row.id);
    if (!scenario) continue;
    if (row.divergence || row.unmetRequirements.length > 0 || row.violations.length > 0) errors.push(`${row.id} did not run as its scenario says`);
    if (row.steps !== scenario.actions.length) errors.push(`${row.id} stopped early`);
    if (JSON.stringify(row.events) !== JSON.stringify(scenario.expect.events)) errors.push(`${row.id} has other events than its scenario`);
    if (row.counts.enters !== row.events.filter((event) => event.type === 'enter').length) errors.push(`${row.id} has a wrong Enter count`);
  }
  const expected = inventory.tests.filter((entry) => entry.status === 'inspected').map((entry) => entry.name);
  if (JSON.stringify(baseline.inspectedOnly.map((entry) => entry.name)) !== JSON.stringify(expected)) errors.push('the inspected-only cases differ from the inventory');
  const replayed = inventory.tests.filter((entry) => entry.status === 'replayed');
  if (replayed.some((entry) => !baseline.executed.some((row) => row.id === entry.scenario))) errors.push('a case is marked replayed and has no row');
  return errors;
}

/** Run the real delivery functions against the fake terminal: the scenarios, then one row per job (`{ trace, defect }`). */
export async function runReplay(scratch, jobs = []) {
  const { ROWS_MARK } = await import('./fake-tmux.ts');
  const input = join(scratch, 'traces.json');
  await writeFile(input, JSON.stringify(jobs));
  const env = childEnv(scratch, { VITEST_INCLUDE_SLOW: '1', BLOOD_DELIVERY_EXPORT: '1', ...(jobs.length > 0 && { BLOOD_DELIVERY_TRACES: input }) });
  const started = performance.now();
  const { stdout } = await exec(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/bench/blood-delivery-replay.slow.test.ts'], { cwd: REPO_ROOT, env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
    .catch((error) => { throw new Error(`The replay failed:\n${error.stdout ?? ''}${error.stderr ?? error.message}`); });
  const line = stdout.split('\n').find((text) => text.includes(ROWS_MARK));
  if (!line) throw new Error('The replay printed no rows.');
  return { rows: JSON.parse(line.slice(line.indexOf(ROWS_MARK) + ROWS_MARK.length)), durationMs: Math.round(performance.now() - started) };
}

MODES.baseline = async ({ scratch }) => {
  const { SCENARIOS } = await import('./scenarios.mjs');
  const inventory = await readJson('inventory.json');
  const errors = inventoryErrors(inventory, SCENARIOS);
  if (errors.length > 0) throw new Error(`Invalid inventory:\n${errors.join('\n')}`);
  const { rows, durationMs } = await runReplay(await createScratch(scratch));
  const baseline = {
    schema: 'overdeck.blood-delivery.baseline/1',
    run: await describeRun(),
    replayDurationMs: durationMs,
    executed: rows.slice(0, SCENARIOS.length),
    inspectedOnly: inventory.tests.filter((entry) => entry.status === 'inspected').map(({ name, path, line, notReplayed }) => ({ name, path, line, reason: notReplayed })),
  };
  const problems = baselineErrors(baseline, inventory, SCENARIOS);
  if (problems.length > 0) throw new Error(`Invalid baseline:\n${problems.join('\n')}`);
  await writeFile(join(PILOT_DIR, 'baseline.json'), `${JSON.stringify(baseline, null, 1)}\n`);
  return { executed: baseline.executed.length, inspectedOnly: baseline.inspectedOnly.length, replayDurationMs: durationMs };
};

/** The evidence lines: every witness, control and sampled path with what the real functions did. */
export async function readEvidence(file = join(PILOT_DIR, 'traces.jsonl.gz')) {
  return gunzipSync(await readFile(file)).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** Build and explore the Blood model, replay what it found, and record the evidence. */
MODES.compare = async ({ scratch, toolchain }) => {
  const { buildModel, exploreAll, toTrace } = await import('./explore.mjs');
  const { gatherEvidence, summarize, witnessErrors } = await import('./mutations.mjs');
  const { SCENARIOS } = await import('./scenarios.mjs');
  const directory = await createScratch(scratch);
  const run = await describeRun();
  const { binary, toolchain: built } = await buildModel(toolchain, directory);
  const started = performance.now();
  const explored = await exploreAll(binary, directory);
  const exploreMs = Math.round(performance.now() - started);
  let replay = null;
  const lines = await gatherEvidence(explored, toTrace, async (jobs) => {
    const { rows, durationMs } = await runReplay(directory, jobs);
    replay = { jobs: jobs.length, durationMs };
    // The baseline ran on an earlier commit: it must give the same rows on this one.
    if (JSON.stringify(rows.slice(0, SCENARIOS.length)) !== JSON.stringify((await readJson('baseline.json')).executed)) throw new Error('The baseline scenarios behave differently on this revision. Run the baseline mode again.');
    return rows.slice(SCENARIOS.length);
  });
  const { kinds, controls, samples, ...exploration } = explored;
  await writeFile(join(PILOT_DIR, 'traces.jsonl.gz'), gzipSync(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), { level: 9 }));
  const summary = summarize(lines);
  await writeFile(join(PILOT_DIR, 'witnesses.json'), `${JSON.stringify(summary, null, 1)}\n`);
  const { writeReport } = await import('./report.mjs');
  await writeReport({ run, toolchain: built, exploreMs, replay, ...exploration });
  return { exploreMs, replay, runs: explored.runs.length, classes: summary.classes, minimalByRule: summary.minimalByRule, conformance: summary.conformance, problems: witnessErrors(summary, lines) };
};

/** Check the committed evidence again. Needs no compiler, no replay and no admission. */
MODES.verify = async () => (await import('./report.mjs')).verify();

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!Object.hasOwn(MODES, mode ?? '')) throw new Error(`Unknown mode "${mode ?? ''}". Use one of: ${Object.keys(MODES).join(', ')}.`);
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    if ((name !== '--scratch' && name !== '--toolchain') || rest[index + 1] === undefined) throw new Error(`Unknown or incomplete option "${name}".`);
    options[name.slice(2)] = rest[index + 1];
  }
  return { mode, options };
}

async function main() {
  const { mode, options } = parseArgs(process.argv.slice(2));
  if (mode !== 'verify' && process.env.OVERDECK_GATE_ADMITTED !== '1') {
    throw new Error('Not admitted. Run this mode through: node scripts/gate-admitted.mjs chain:blood-delivery -- node --import tsx benchmarks/blood/delivery/run.mjs MODE');
  }
  process.stdout.write(`${JSON.stringify(await MODES[mode](options), null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Not awaited here: the modes import this module, and it must finish loading first.
  main().catch((error) => {
    process.stderr.write(`blood-delivery: ${error.message}\n`);
    process.exitCode = 1;
  });
}
