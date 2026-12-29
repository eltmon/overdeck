/**
 * PAN-7965: builds the Blood model with the pinned toolchain, explores it
 * within fixed bounds, and turns its output into traces of scenarios.mjs.
 */
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { CONTROLS } from './mutations.mjs';
import { childEnv, PILOT_DIR, sha256 } from './run.mjs';
import { assertTraces, FRESH, parseActions, TRACE_SCHEMA } from './scenarios.mjs';

const exec = promisify(execFile);

export const BLOOD_VERSION = '0.0.26';
export const BLOOD_ARCHIVE_SHA256 = '48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6';

/** The order is the numbering of native/main.blood. */
export const RULES = Object.freeze([
  'none', 'duplicate-confirmed', 'provisional-success', 'stray-enter-after-replacement', 'enter-into-observed-menu', 'no-recovery',
  'duplicate-live', 'stray-enter', 'enter-into-unobserved-menu', 'false-success',
]);
export const MUTANTS = Object.freeze(['none', 'terminal-guard-disabled', 'poison-trusted', 'target-change-ignored']);

export const LIMITS = Object.freeze({ maxStates: 200_000, maxDepth: 24, timeoutMs: 120_000, maxRssBytes: 1024 ** 3 });

const QUIET = { reads: 0, replies: 0, faults: 0, crashes: 0, replacements: 0, deaths: 0, menus: 0, typing: 0, attempts: 3, serial: false };
const profile = (phase, bounds, maxDepth = null) => ({ phase, maxDepth, bounds: { ...QUIET, ...bounds } });

/**
 * Two callers in every profile. `maxDepth: null` means only the state limit can
 * stop the walk. The two combined profiles do not fit the state limit, so the
 * focused ones carry the complete results: each holds one or two kinds of fault.
 */
export const PROFILES = Object.freeze({
  races: profile('no-crash', { typing: 1 }),
  'failed-read': profile('no-crash', { reads: 1, faults: 1, typing: 1 }),
  'lost-reply': profile('no-crash', { replies: 1, faults: 1, typing: 1 }),
  'replaced-pane': profile('no-crash', { replacements: 1, typing: 1, attempts: 2 }),
  'dead-pane': profile('no-crash', { deaths: 1, replacements: 1, attempts: 2 }),
  menu: profile('no-crash', { menus: 1, typing: 1 }),
  'all-but-crash': profile('no-crash', { reads: 1, replies: 1, faults: 2, replacements: 1, deaths: 1, menus: 1, typing: 1 }),
  crash: profile('crash', { crashes: 1, typing: 1 }),
  'crash-failed-read': profile('crash', { crashes: 1, reads: 1, faults: 1 }),
  'crash-lost-reply': profile('crash', { crashes: 1, replies: 1, faults: 1 }),
  'crash-replaced-pane': profile('crash', { crashes: 1, replacements: 1, attempts: 2 }),
  'all-faults': profile('crash', { crashes: 1, reads: 1, replies: 1, faults: 2, replacements: 1, deaths: 1, menus: 1, typing: 1 }, 24),
});

/** Where the unmodified protocol holds, so that only a planted defect can break a rule. */
export const CONTROL_BOUNDS = Object.freeze({ ...QUIET, crashes: 1, replacements: 1, typing: 1, attempts: 2, serial: true });

/** A rule that the bounds can never reach is left out, so that it is not reported as holding. */
export function reachable(rule, bounds) {
  if (rule === 'stray-enter') return bounds.typing > 0;
  if (rule === 'stray-enter-after-replacement') return bounds.typing > 0 && bounds.replacements > 0;
  if (rule === 'enter-into-observed-menu' || rule === 'enter-into-unobserved-menu') return bounds.menus > 0;
  return true;
}

/** Every run of the pilot, in a fixed order. */
export function plannedRuns() {
  return Object.entries(PROFILES).flatMap(([name, { phase, maxDepth, bounds }]) => RULES.slice(1)
    .filter((rule) => reachable(rule, bounds))
    .map((rule) => ({ id: `${name}/${rule}`, profile: name, phase, rule, mutant: 'none', bounds, maxStates: LIMITS.maxStates, maxDepth })));
}

export function modelArgs(run, { harvest = false, samples = 0 } = {}) {
  const p = run.bounds;
  return [
    RULES.indexOf(run.rule), MUTANTS.indexOf(run.mutant), p.reads, p.replies, p.faults, p.crashes, p.replacements, p.deaths,
    p.menus, p.typing, p.attempts, p.serial ? 1 : 0, run.maxStates, run.maxDepth ?? 1_000_000, samples, harvest ? 1 : 0,
  ].map(String);
}

/** One `witness`, `kind` or `sample` line of the model as a trace with its predicted events and end state. */
export function toTrace(line, { id, title, origin = 'model' }) {
  const [first, second] = line.post.accepted;
  const accepted = { ...(first > 0 && { 1: first }), ...(second > 0 && { 2: second }) };
  return {
    schema: TRACE_SCHEMA, id, title, origin, initial: { ...FRESH }, actions: parseActions(line.actions), requires: [],
    expect: { events: line.events, post: { ...line.post, accepted } },
  };
}

/** What a run may claim. Only a finished walk proves; every stop, abort or unknown is inconclusive. */
export function conclusion(run) {
  if (run.aborted) return 'inconclusive';
  if (run.verdict === 'proved') return 'holds-within-bounds';
  if (run.verdict === 'violated') return 'violated';
  return 'inconclusive';
}

/** Parse the output of one model process. */
export function parseModelOutput(stdout) {
  const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const error = lines.find((line) => line.type === 'error');
  if (error) throw new Error(`The model refused its arguments: ${error.detail}`);
  const of = (type) => lines.filter((line) => line.type === type);
  return { run: of('run')[0] ?? null, witness: of('witness')[0] ?? null, kinds: of('kind'), samples: of('sample') };
}

/** Resident memory of a process and its children, in bytes. */
async function residentBytes(pid) {
  const children = (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '')).split(' ').filter(Boolean);
  const own = /VmRSS:\s+(\d+) kB/.exec(await readFile(`/proc/${pid}/status`, 'utf8').catch(() => ''));
  const rest = await Promise.all(children.map(residentBytes));
  return Number(own?.[1] ?? 0) * 1024 + rest.reduce((sum, bytes) => sum + bytes, 0);
}

/** Run one model process under the time and memory limits. An abort is recorded, never dropped. */
export async function runModel(binary, scratch, run, options = {}, limits = LIMITS) {
  const started = performance.now();
  const child = spawn('/usr/bin/time', ['-q', '-f', 'USAGE %U %S %M', binary, ...modelArgs(run, options)], { env: childEnv(scratch), detached: true });
  let stdout = '';
  let stderr = '';
  let aborted = null;
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const stop = (reason) => {
    aborted ??= reason;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ }
  };
  const deadline = setTimeout(stop, limits.timeoutMs, 'deadline');
  const memory = setInterval(async () => { if (await residentBytes(child.pid) > limits.maxRssBytes) stop('memory'); }, 50);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); })
    .finally(() => { clearTimeout(deadline); clearInterval(memory); });
  const wallMs = performance.now() - started;
  if (!aborted && code !== 0) throw new Error(`The model exited with ${code}: ${stderr || stdout}`);
  const usage = /USAGE (\S+) (\S+) (\d+)/.exec(stderr);
  const output = aborted ? { run: null, witness: null, kinds: [], samples: [] } : parseModelOutput(stdout);
  return {
    ...output, aborted, wallMs: Math.round(wallMs * 10) / 10,
    cpuMs: usage ? Math.round((Number(usage[1]) + Number(usage[2])) * 1000) : null,
    maxRssBytes: usage ? Number(usage[3]) * 1024 : null,
  };
}

/** Check the archive hash, unpack it into the scratch directory, then check, test and build the model. */
export async function buildModel(archive, scratch) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Native comparison blocked: the pinned toolchain is for Linux x86_64.');
  if (!archive) throw new Error(`Native comparison blocked: pass --toolchain with the path of blood-${BLOOD_VERSION}-linux-x86_64.tar.gz.`);
  const data = await readFile(archive).catch((error) => { throw new Error(`Native comparison blocked: ${error.code} while reading the toolchain archive.`); });
  if (sha256(data) !== BLOOD_ARCHIVE_SHA256) throw new Error('Native comparison blocked: the toolchain archive has the wrong SHA-256.');
  await writeFile(join(scratch, '.nobackup'), '');
  const [tools, work] = [join(scratch, 'toolchain'), join(scratch, 'native')];
  await mkdir(tools);
  await mkdir(work);
  await exec('tar', ['xzf', archive, '-C', tools, '--no-same-owner'], { env: childEnv(scratch) });
  const env = childEnv(scratch, { BLOOD_CC: '/usr/bin/clang-18', BLOOD_TOOLCHAIN_AUTO: '0' }); // HOME is the scratch directory, so the package cache is private too
  const blood = async (...args) => {
    const started = performance.now();
    const { stdout } = await exec(join(tools, 'blood'), args, { cwd: work, env, maxBuffer: 16 * 1024 * 1024 })
      .catch((error) => { throw new Error(`Native comparison blocked: blood ${args[0]} failed:\n${error.stdout}${error.stderr}`); });
    return { stdout, ms: Math.round(performance.now() - started) };
  };
  const native = join(PILOT_DIR, 'native');
  const files = (await readdir(native)).sort();
  const sources = {};
  for (const file of files) {
    await copyFile(join(native, file), join(work, file));
    sources[file] = sha256(await readFile(join(work, file)));
  }
  const version = (await blood('--version')).stdout.trim();
  if (!version.startsWith(`blood ${BLOOD_VERSION} `)) throw new Error(`Native comparison blocked: the compiler says "${version}".`);
  const fetch = await blood('pkg', 'fetch');
  const check = await blood('check');
  const tests = await blood('test');
  const build = await blood('build', 'delivery_model.main', '-o', join(scratch, 'model'));
  const clang = (await exec('/usr/bin/clang-18', ['--version'], { env })).stdout.split('\n')[0];
  return {
    binary: join(scratch, 'model'),
    toolchain: {
      version, archiveSha256: BLOOD_ARCHIVE_SHA256, clang, buildCommand: 'blood build delivery_model.main -o model', sources,
      binarySha256: sha256(await readFile(join(scratch, 'model'))),
      fetchMs: fetch.ms, checkMs: check.ms, testMs: tests.ms, buildMs: build.ms, tests: tests.stdout.trim().split('\n').at(-1),
    },
  };
}

/** The faults and outside changes in a schedule, without their order or their actor. */
export function faultsOf(actions) {
  return actions.map((line) => line.split(' ')).filter(([actor, , outcome]) => actor === 'env' || outcome)
    .map(([, op, outcome]) => (outcome ? `${op} ${outcome}` : op)).sort();
}

/**
 * The shortest trace per rule and set of faults. None is dropped: `minimal` is
 * false when a smaller set of faults also breaks the rule, perhaps in another way.
 */
export function distinctKinds(entries) {
  const kinds = new Map();
  for (const entry of entries) {
    const faults = faultsOf(entry.line.actions);
    const key = `${entry.rule}|${faults.join(',')}`;
    const known = kinds.get(key);
    if (!known || entry.line.actions.length < known.line.actions.length) kinds.set(key, { ...entry, faults });
  }
  const all = [...kinds.values()];
  const within = (small, large) => small.length < large.length && small.every((fault) => small.filter((f) => f === fault).length <= large.filter((f) => f === fault).length);
  return all.map((entry) => ({ ...entry, minimal: !all.some((other) => other.rule === entry.rule && within(other.faults, entry.faults)) }))
    .sort((a, b) => RULES.indexOf(a.rule) - RULES.indexOf(b.rule) || a.line.actions.length - b.line.actions.length || a.faults.join().localeCompare(b.faults.join()));
}

const REPETITIONS = 5;
const SAMPLES_PER_PROFILE = 40;

/** Run the plan: five measured repetitions per run, then the witnesses, the controls and the samples. */
export async function exploreAll(binary, scratch) {
  const runs = [];
  const found = [];
  for (const plan of plannedRuns()) {
    const measured = [];
    for (let repetition = 0; repetition < REPETITIONS; repetition += 1) measured.push(await runModel(binary, scratch, plan));
    const facts = measured.map(({ run, witness, aborted }) => JSON.stringify({ run, witness, aborted }));
    const { run, aborted } = measured[0];
    const result = {
      id: plan.id, profile: plan.profile, phase: plan.phase, rule: plan.rule, maxStates: plan.maxStates, maxDepth: plan.maxDepth,
      verdict: run?.verdict ?? null, reason: run?.reason ?? aborted, aborted, states: run?.states ?? null, transitions: run?.transitions ?? null,
      duplicates: run ? run.transitions - run.states + 1 : null, depth: run?.depth ?? null, deterministic: new Set(facts).size === 1,
      wallMs: measured.map((entry) => entry.wallMs), cpuMs: measured.map((entry) => entry.cpuMs), maxRssBytes: measured.map((entry) => entry.maxRssBytes),
    };
    runs.push({ ...result, conclusion: conclusion(result) });
    if (run?.verdict === 'violated') {
      const { kinds } = await runModel(binary, scratch, plan, { harvest: true });
      found.push(...kinds.map((line) => ({ rule: plan.rule, profile: plan.profile, line })));
    }
  }
  const controls = [];
  const control = (rule, mutant) => ({ rule, mutant, bounds: CONTROL_BOUNDS, maxStates: LIMITS.maxStates, maxDepth: null });
  for (const { rule, mutant } of CONTROLS) {
    const [healthy, faulty] = [await runModel(binary, scratch, control(rule, 'none')), await runModel(binary, scratch, control(rule, mutant))];
    controls.push({ rule, mutant, healthyVerdict: healthy.run.verdict, healthyStates: healthy.run.states, faultyVerdict: faulty.run.verdict, line: faulty.witness });
  }
  const samples = [];
  for (const [name, { bounds, maxDepth }] of Object.entries(PROFILES)) {
    const plan = { rule: 'none', mutant: 'none', bounds, maxStates: LIMITS.maxStates, maxDepth };
    const output = await runModel(binary, scratch, plan, { samples: SAMPLES_PER_PROFILE });
    samples.push(...output.samples.map((line, index) => toTrace(line, { id: `sample-${name}-${index + 1}`, title: `Sampled path of ${name}` })));
  }
  const tiny = await runModel(binary, scratch, { ...plannedRuns()[0], maxStates: 20 });
  const budgetProbe = { maxStates: 20, verdict: tiny.run.verdict, reason: tiny.run.reason, states: tiny.run.states, depth: tiny.run.depth, conclusion: conclusion({ ...tiny.run, aborted: tiny.aborted }) };
  if (budgetProbe.conclusion !== 'inconclusive') throw new Error('A walk of 20 states claimed a result.');
  return { repetitions: REPETITIONS, budgetProbe, runs, kinds: distinctKinds(found), controls, samples: assertTraces(samples) };
}
