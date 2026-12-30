/**
 * PAN-8105: builds the Blood model with the pinned toolchain, walks its
 * profiles within fixed limits, and turns its output into traces of trace.mjs.
 *
 * The model is a second description of the protocol, written from the source and
 * the tables of the PRD. Nothing here knows harness.ts.
 */
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { childEnv, sha256 } from '../delivery/run.mjs';
import { CONTROLS } from './classify.mjs';
import { DIR, readJson } from './run.mjs';
import { assertTraces, brokenRules, parseActions, RULES, TRACE_SCHEMA } from './trace.mjs';

const exec = promisify(execFile);

export const BLOOD_VERSION = '0.0.26';
export const BLOOD_ARCHIVE_SHA256 = '48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6';

export const LIMITS = Object.freeze({ maxStates: 200_000, timeoutMs: 120_000, maxRssBytes: 1024 ** 3 });
export const REPETITIONS = 3;
export const SAMPLES_PER_PROFILE = 10;

/** These three lists have the numbering of native/main.blood and native/model.blood. */
const MODEL_RULES = ['none', ...RULES, 'any'];
export const MUTANTS = Object.freeze(['none', 'reservation-bypassed', 'lost-reply-as-refused', 'reservation-kept']);
export const FAULTS = Object.freeze([
  'lost-reply', 'timeout', 'unreadable-token', 'refused', 'missing-socket', 'missing-echo', 'stale-screen', 'menu', 'dashboard-restart', 'new-supervisor',
]);

/** Each fault of a profile can happen once. The pairs come last and run only after every other walk has finished. */
export const PROFILES = Object.freeze([
  { name: 'races', faults: [] },
  ...FAULTS.map((fault) => ({ name: fault, faults: [fault] })),
  { name: 'lost-reply+missing-socket', faults: ['lost-reply', 'missing-socket'] },
  { name: 'lost-reply+unreadable-token', faults: ['lost-reply', 'unreadable-token'] },
]);

export function modelArgs({ faults, rule, mutant = 'none', maxStates = LIMITS.maxStates }, { samples = 0, harvest = false } = {}) {
  const numbers = [MODEL_RULES.indexOf(rule), MUTANTS.indexOf(mutant), faults.reduce((bits, fault) => bits + 2 ** FAULTS.indexOf(fault), 0), maxStates, samples, harvest ? 1 : 0];
  if (numbers.some((number) => !Number.isInteger(number) || number < 0)) throw new Error(`Unknown rule, control or fault in ${JSON.stringify({ faults, rule, mutant })}.`);
  return numbers.map(String);
}

/** Parse the output of one model process. */
export function parseModelOutput(stdout) {
  const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const error = lines.find((line) => line.type === 'error');
  if (error) throw new Error(`The model refused its arguments: ${error.detail}`);
  const of = (type) => lines.filter((line) => line.type === type);
  return { run: of('run')[0] ?? null, witness: of('witness')[0] ?? null, kinds: of('kind'), samples: of('sample') };
}

/** What a walk may claim. Only a finished one proves; every stop, abort or unknown is inconclusive. */
export function conclusion({ verdict, aborted }) {
  if (aborted) return 'inconclusive';
  if (verdict === 'proved') return 'holds-within-bounds';
  return verdict === 'violated' ? 'violated' : 'inconclusive';
}

/** One trace line of the model as a trace with its prediction. The rules follow from the predicted row. */
export function toTrace(line, { id, title, origin, call }) {
  const actions = parseActions(line.actions);
  const accepted = {};
  for (const { incarnation, copies } of line.events) if (copies?.length > 0) (accepted[incarnation] ??= []).push(...copies);
  const { composer, ...rest } = line.post;
  const row = { events: line.events, post: { composer, accepted, ...rest }, probe: line.probe };
  const rules = brokenRules({ actions, ...row });
  // The model marks a rule by itself, so this compares two readings of the rules table.
  if (RULES.includes(line.rule) ? !rules.includes(line.rule) : rules.length > 0) throw new Error(`${id}: the model says "${line.rule}", its events say [${rules.join(', ')}].`);
  return { schema: TRACE_SCHEMA, id, title, origin, call, actions, expect: { ...row, rules }, note: '' };
}

/** The faults and outside changes in a schedule, without their order or their actor. */
export function faultsOf(actions) {
  return actions.filter(({ actor, op, outcome }) => actor === 'env' || op === 'timeout' || outcome !== 'ok')
    .map(({ op, outcome }) => (outcome === undefined || outcome === 'ok' ? op : `${op} ${outcome}`)).sort();
}

/** The shortest trace for each set of faults. The model prints shorter paths first. */
export function shortestPerFaultSet(lines) {
  const kept = new Map();
  for (const line of lines) {
    const key = faultsOf(parseActions(line.actions)).join(', ');
    if (!kept.has(key) || line.actions.length < kept.get(key).actions.length) kept.set(key, line);
  }
  return [...kept.values()];
}

/** Resident memory of a process and its children, in bytes. */
async function residentBytes(pid) {
  const children = (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '')).split(' ').filter(Boolean);
  const own = /VmRSS:\s+(\d+) kB/.exec(await readFile(`/proc/${pid}/status`, 'utf8').catch(() => ''));
  const rest = await Promise.all(children.map(residentBytes));
  return Number(own?.[1] ?? 0) * 1024 + rest.reduce((sum, bytes) => sum + bytes, 0);
}

/** Run one model process under the time and memory limits. An abort is recorded, never dropped. */
export async function runModel(binary, scratch, walk, options = {}, limits = LIMITS) {
  const started = performance.now();
  const child = spawn('/usr/bin/time', ['-q', '-f', 'USAGE %U %S %M', binary, ...modelArgs(walk, options)], { env: childEnv(scratch), detached: true });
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
  const wallMs = Math.round((performance.now() - started) * 10) / 10;
  if (!aborted && code !== 0) throw new Error(`The model exited with ${code}: ${stderr || stdout}`);
  const usage = /USAGE (\S+) (\S+) (\d+)/.exec(stderr);
  return {
    ...(aborted ? { run: null, witness: null, kinds: [], samples: [] } : parseModelOutput(stdout)), aborted, wallMs,
    cpuMs: usage ? Math.round((Number(usage[1]) + Number(usage[2])) * 1000) : null,
    maxRssBytes: usage ? Number(usage[3]) * 1024 : null,
  };
}

const blocked = (reason) => new Error(`Native comparison blocked: ${reason}`);

/** Check the hash of the archive, unpack it into the new scratch folder, then check, test and build the model there. */
export async function buildModel(archive, scratch) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw blocked('the pinned toolchain is for Linux x86_64.');
  if (!archive) throw blocked(`pass --toolchain with the path of blood-${BLOOD_VERSION}-linux-x86_64.tar.gz.`);
  const data = await readFile(archive).catch((error) => { throw blocked(`${error.code} while reading the toolchain archive.`); });
  if (sha256(data) !== BLOOD_ARCHIVE_SHA256) throw blocked('the toolchain archive has the wrong SHA-256.');
  await writeFile(join(scratch, '.nobackup'), '');
  const [tools, work] = [join(scratch, 'toolchain'), join(scratch, 'native')];
  await mkdir(tools);
  await mkdir(work);
  await exec('tar', ['xzf', archive, '-C', tools, '--no-same-owner'], { env: childEnv(scratch) });
  const env = childEnv(scratch, { BLOOD_CC: '/usr/bin/clang-18', BLOOD_TOOLCHAIN_AUTO: '0' }); // HOME is the scratch folder, so the package cache is private too
  const blood = async (...args) => {
    const started = performance.now();
    const { stdout } = await exec(join(tools, 'blood'), args, { cwd: work, env, maxBuffer: 16 * 1024 * 1024 })
      .catch((error) => { throw blocked(`blood ${args[0]} failed:\n${error.stdout}${error.stderr}`); });
    return { stdout, ms: Math.round(performance.now() - started) };
  };
  const native = join(DIR, 'native');
  const sources = {};
  for (const file of (await readdir(native)).sort()) {
    await copyFile(join(native, file), join(work, file));
    sources[file] = sha256(await readFile(join(work, file)));
  }
  const version = (await blood('--version')).stdout.trim();
  if (!version.startsWith(`blood ${BLOOD_VERSION} `)) throw blocked(`the compiler says "${version}".`);
  const fetch = await blood('pkg', 'fetch');
  const check = await blood('check');
  const tests = await blood('test');
  const binary = join(scratch, 'model');
  const build = await blood('build', 'supervisor_model.main', '-o', binary);
  const clang = (await exec('/usr/bin/clang-18', ['--version'], { env })).stdout.split('\n')[0];
  return {
    binary,
    toolchain: {
      version, archiveSha256: BLOOD_ARCHIVE_SHA256, clang, sources, tests: tests.stdout.trim().split('\n').at(-1),
      fetchMs: fetch.ms, checkMs: check.ms, testMs: tests.ms, buildMs: build.ms,
    },
  };
}

/** Walk one rule of one profile: three times when the walk finishes, once when a limit cuts it off. */
async function walkRule(model, { name, faults }, rule) {
  const measured = [await model({ faults, rule })];
  const { run, witness, aborted } = measured[0];
  const verdict = run?.verdict ?? null;
  const result = conclusion({ verdict, aborted });
  const facts = (output) => JSON.stringify([output.run, output.witness, output.aborted]);
  while (result !== 'inconclusive' && measured.length < REPETITIONS) measured.push(await model({ faults, rule }));
  if (measured.some((output) => facts(output) !== facts(measured[0]))) throw new Error(`${name}/${rule}: two repetitions of one walk differ.`);
  return {
    profile: name, rule, maxStates: LIMITS.maxStates, verdict, conclusion: result,
    end: aborted ?? run.reason ?? (verdict === 'violated' ? 'violation' : 'exhausted'),
    states: run?.states ?? null, transitions: run?.transitions ?? null, depth: run?.depth ?? null, steps: witness?.actions.length ?? null,
    wallMs: measured.map((output) => output.wallMs), cpuMs: measured.map((output) => output.cpuMs), maxRssBytes: measured.map((output) => output.maxRssBytes),
  };
}

export function walkLine(walk) {
  return `${walk.profile}/${walk.rule}: ${walk.conclusion} (${walk.end}; limit ${walk.maxStates} states) ${walk.states ?? '?'} states, ${walk.transitions ?? '?'} transitions, `
    + `depth ${walk.depth ?? '?'}, wall ${walk.wallMs.join('/')} ms, cpu ${walk.cpuMs.map((ms) => ms ?? '?').join('/')} ms, peak ${walk.maxRssBytes.map((bytes) => (bytes === null ? '?' : Math.round(bytes / 1024 ** 2))).join('/')} MiB`;
}

/** Run the whole plan. `model` runs one walk; a check may pass its own. */
export async function exploreAll(binary, scratch, model = (walk, options) => runModel(binary, scratch, walk, options)) {
  const [{ call }] = await readJson('scenarios.json');
  const [walks, violations, samples, skipped] = [[], [], [], []];
  for (const profile of PROFILES) {
    const { name, faults } = profile;
    if (faults.length > 1 && walks.some((walk) => walk.conclusion === 'inconclusive')) {
      skipped.push({ profile: name, reason: 'a walk with at most one fault did not finish' });
      continue;
    }
    const slug = name.replace('+', '-');
    for (const rule of RULES) {
      const walk = await walkRule(model, profile, rule);
      walks.push(walk);
      if (walk.conclusion !== 'violated') continue;
      const { kinds, run, aborted } = await model({ faults, rule }, { harvest: true });
      if (conclusion({ verdict: run?.verdict, aborted }) !== 'holds-within-bounds') throw new Error(`${name}/${rule}: the list of violations is not complete.`);
      for (const [index, line] of shortestPerFaultSet(kinds).entries()) {
        const trace = toTrace(line, { id: `${slug}-${rule}-${index + 1}`, title: `${rule} in the profile ${name}`, origin: 'model', call });
        violations.push({ rule, profile: name, faults: faultsOf(trace.actions), trace });
      }
    }
    const output = await model({ faults, rule: 'any' }, { samples: SAMPLES_PER_PROFILE });
    samples.push(...output.samples.map((line, index) => ({
      profile: name, trace: toTrace(line, { id: `sample-${slug}-${index + 1}`, title: `Sampled path of the profile ${name}`, origin: 'sample', call }),
    })));
  }
  const tiny = await model({ faults: [], rule: RULES[0], maxStates: 20 });
  const budgetProbe = { profile: 'races', maxStates: 20, verdict: tiny.run?.verdict ?? null, end: tiny.aborted ?? tiny.run.reason ?? 'exhausted', states: tiny.run?.states ?? null, conclusion: conclusion({ verdict: tiny.run?.verdict, aborted: tiny.aborted }) };
  if (budgetProbe.conclusion !== 'inconclusive') throw new Error('A walk of 20 states claimed a result.');
  assertTraces([...violations, ...samples].map(({ trace }) => trace));
  return { walks, skipped, violations, samples, budgetProbe };
}

/** Walk each planted defect and its healthy twin. A twin that is not proved ends the run: no easier profile is chosen. */
export async function exploreControls(binary, scratch, model = (walk) => runModel(binary, scratch, walk)) {
  const [{ call }] = await readJson('scenarios.json');
  const controls = [];
  for (const { mutant, profile, rule } of CONTROLS) {
    const { faults } = PROFILES.find(({ name }) => name === profile);
    const [healthy, faulty] = [await model({ faults, rule }), await model({ faults, rule, mutant })];
    if (healthy.run?.verdict !== 'proved') throw new Error(`The healthy twin of ${mutant} is ${healthy.aborted ?? healthy.run.verdict} in ${profile}, not proved.`);
    if (faulty.run?.verdict !== 'violated') throw new Error(`The model does not see the defect ${mutant} in ${profile}.`);
    const trace = toTrace(faulty.witness, { id: `control-${mutant}`, title: `Planted defect ${mutant} in the profile ${profile}`, origin: 'control', call });
    controls.push({ mutant, profile, rule, model: { faulty: faulty.run.verdict, faultyStates: faulty.run.states, healthy: healthy.run.verdict, healthyStates: healthy.run.states }, trace });
  }
  return controls;
}
