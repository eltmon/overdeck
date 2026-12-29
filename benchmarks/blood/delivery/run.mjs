/**
 * PAN-7965: entry point of the keyed-delivery pilot.
 *
 *   node scripts/gate-admitted.mjs chain:blood-delivery -- \
 *     node --import tsx benchmarks/blood/delivery/run.mjs MODE [--scratch DIR] [--toolchain DIR]
 *
 * Modes load their code on demand, so `baseline` and `verify` need no compiler.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { cpus, homedir, loadavg, release, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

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

MODES.baseline = async () => {
  const { SCENARIOS } = await import('./scenarios.mjs');
  const inventory = await readJson('inventory.json');
  const errors = inventoryErrors(inventory, SCENARIOS);
  if (errors.length > 0) throw new Error(`Invalid inventory:\n${errors.join('\n')}`);
  const count = (status) => inventory.tests.filter((test) => test.status === status).length;
  return { run: await describeRun(), tests: inventory.tests.length, inspected: count('inspected'), replayed: count('replayed'), scenarios: SCENARIOS.length };
};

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
  await main().catch((error) => {
    process.stderr.write(`blood-delivery: ${error.message}\n`);
    process.exitCode = 1;
  });
}
