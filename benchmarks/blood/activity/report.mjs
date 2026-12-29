/**
 * PAN-7963: recomputes everything the report claims from the stored rows, and
 * refuses rows that are missing, changed or inconsistent. It needs no compiler
 * and measures nothing.
 *
 * `node --import tsx benchmarks/blood/activity/report.mjs` writes the tables
 * between the markers of `docs/research/blood-activity.md`; `verify` compares them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { comparisonsOf, decide, decisiveRows, HELD_OUT_CELL, NATIVE_CASES, summarizeAttempts, TOOLCHAIN, unclearCells } from './compare.mjs';
import { CELLS, HELD_OUT_SEED, PRIMARY_CELL, SEED } from './fixtures.mjs';
import { readEvidence, sha256, summarize } from './metrics.mjs';
import { casesFor } from './oracle.mjs';
import { identityOf } from './run.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPORT = fileURLToPath(new URL('../../../docs/research/blood-activity.md', import.meta.url));
const ARMS = ['current', 'control', 'blood'];
const NAMES = { current: 'Current reader', control: 'TypeScript control', blood: 'Blood' };

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const isResult = (row) => row.phase === 'result';
const measured = (rows) => rows.filter((row) => !isResult(row));

export const loadEvidence = (folder = HERE) => ({ baseline: readEvidence(folder, 'baseline'), results: readEvidence(folder, 'results') });

// ------------------------------------------------------------ consistency ---

/** Blocks each arm must have, by phase. Warmups are at least the plan's: a broken arm is warmed again. */
function expectedBlocks(cell, attempt, plan, idleCell) {
  if (cell === HELD_OUT_CELL) return { warm: plan.warmPairs };
  if (attempt === 2) return { warm: plan.warmPairs * 2, burst: plan.bursts * 2 };
  return { cold: plan.coldPairs, warm: plan.warmPairs, burst: plan.bursts, probe: plan.probes, 'probe-control': plan.probes, ...(cell === idleCell && { idle: 5 }) };
}

/** Throws at the first thing that does not fit. Returns the recomputed decision. */
export function checkEvidence({ baseline, results }) {
  const { manifest, rows } = results;
  const refuse = (what) => { throw new Error(`inconsistent evidence: ${what}`); };
  const samples = measured(rows);

  if (!same(manifest.cells.map(({ id }) => id), CELLS.map(({ id }) => id))) refuse('the cells are not those of the plan');
  if (!same(identityOf(manifest), identityOf(baseline.manifest))) refuse('inputs or results differ from the first baseline');
  if (manifest.toolchain.archiveSha256 !== TOOLCHAIN.archiveSha256) refuse('another toolchain');
  if (samples.some((row) => row.runId !== manifest.runId)) refuse('rows of another run');
  if (manifest.code.readerChangedSinceBaseline.length > 0) refuse('the reader changed since the planned baseline');

  const digests = new Map();
  for (const cell of [...manifest.cells, ...manifest.heldOutCells]) {
    const stored = rows.find((row) => isResult(row) && row.cell === cell.id && row.seed === cell.seed);
    if (!stored || sha256(JSON.stringify(stored.activity)) !== cell.result.digest) refuse(`the result of ${cell.id} with seed ${cell.seed} is missing or changed`);
    digests.set(cell.seed === SEED ? cell.id : `${cell.id}/${HELD_OUT_SEED}`, cell.result.digest);
  }

  const repeated = [...new Set(samples.filter((row) => row.attempt !== 1).map((row) => row.cell))];
  const groups = Map.groupBy(samples, (row) => [row.cell, row.attempt, row.arm, row.phase].join(' '));
  const planned = [...manifest.cells.map(({ id }) => [id, 1]), ...repeated.map((id) => [id, 2]), [HELD_OUT_CELL, 1]];
  for (const [cell, attempt] of planned) {
    for (const arm of ARMS) {
      for (const [phase, count] of Object.entries(expectedBlocks(cell, attempt, manifest.plan, PRIMARY_CELL))) {
        const blocks = (groups.get([cell, attempt, arm, phase].join(' ')) ?? []).map((row) => row.block).sort((a, b) => a - b);
        if (!same(blocks, Array.from({ length: count }, (_, block) => block))) refuse(`${cell} ${arm} ${phase} attempt ${attempt} has ${blocks.length} samples, not ${count}`);
      }
      if ((groups.get([cell, attempt, arm, 'warmup'].join(' ')) ?? []).length < manifest.plan.warmups) refuse(`${cell} ${arm} was not warmed`);
    }
  }
  for (const row of samples) {
    if (!row.ok) {
      if (!row.error) refuse('a failed sample without a reason');
      continue;
    }
    if (row.jobs.some((job) => job.digest !== digests.get(row.cell))) refuse(`a sample of ${row.cell} ${row.arm} has another result but counts as good`);
    if (row.phase !== 'idle' && row.phase !== 'cold' && row.phase !== 'prime' && row.ms !== Math.max(...row.jobs.map((job) => job.ms))) refuse(`a sample of ${row.cell} ${row.arm} does not end with its last job`);
  }

  const suites = [[`seed ${SEED}`, casesFor(SEED).length], [`seed ${HELD_OUT_SEED}`, casesFor(HELD_OUT_SEED).length], ['native cases', NATIVE_CASES.length], [`cells of seed ${SEED}`, CELLS.length], [`cells of seed ${HELD_OUT_SEED}`, CELLS.length]];
  for (const arm of ['blood', 'control']) {
    if (!same(manifest.answers[arm].map(({ suite, cases }) => [suite, cases]), suites)) refuse(`the answers of ${arm} were not all checked`);
  }
  if (manifest.faults.length !== 6) refuse('a fault check is missing');
  if (!same(summarizeAttempts(samples, manifest.cells, manifest.heldOutCells), manifest.summary)) refuse('the summary does not follow from the rows');
  if (!same(summarize(measured(baseline.rows), baseline.manifest.cells), baseline.manifest.summary)) refuse('the summary of the first baseline does not follow from its rows');
  // Last, because the bootstrap takes seconds.
  if (!same(unclearCells(samples.filter((row) => row.attempt === 1)).sort(), [...repeated].sort())) refuse('the repeated cells are not the inconclusive ones');
  const decision = decide({ rows: samples, answers: manifest.answers.blood, faults: manifest.faults });
  if (decision.verdict !== manifest.verdict || !same(decision.reasons, manifest.reasons)) refuse(`the rows give the verdict ${decision.verdict}, not ${manifest.verdict}`);
  return decision;
}

// ----------------------------------------------------------------- tables ---

const table = (head, rows) => [head, head.map((_, index) => (index === 0 ? '---' : '---:')), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
const fixed = (value) => value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2);
const percent = (value) => `${(value * 100).toFixed(1)}%`;
const interval = (measure) => (measure ? `${percent(measure.saving.estimate)} (${percent(measure.saving.low)} to ${percent(measure.saving.high)})` : 'none');
const change = (measure) => (measure ? `${fixed(measure.from)} → ${fixed(measure.to)}` : 'none');
const range = ({ p50, min, max }) => `${fixed(p50)} (${fixed(min)} to ${fixed(max)})`;

/** Every table of the report by name, from the rows alone. */
export function tablesOf({ baseline, results }, { rules }) {
  const { manifest, rows } = results;
  const samples = measured(rows);
  const decisive = summarizeAttempts(decisiveRows(samples), manifest.cells, manifest.heldOutCells);
  // Phases that a repetition leaves out come from the first attempt.
  const find = (cell, arm, phase) => decisive.find((entry) => entry.cell === cell && entry.arm === arm && entry.phase === phase)
    ?? manifest.summary.find((entry) => entry.cell === cell && entry.arm === arm && entry.phase === phase);
  const before = (cell, arm, phase) => baseline.manifest.summary.find((entry) => entry.cell === cell && entry.arm === arm && entry.phase === phase);
  const cells = manifest.cells.map(({ id }) => id);
  const each = (phase, columns, names = cells) => names.flatMap((cell) => ARMS.map((arm) => [cell, NAMES[arm], ...columns(find(cell, arm, phase))]));
  const versusBoth = comparisonsOf(samples);
  const algorithm = comparisonsOf(samples, 'control', ['current']);
  const savings = (entries) => entries.map((entry) => [
    entry.cell, entry.phase === 'burst' ? 'four jobs' : 'one job', NAMES[entry.versus], entry.pairs, change(entry.p50), interval(entry.p50), change(entry.p95), interval(entry.p95), change(entry.peakRss), interval(entry.peakRss),
  ]);
  const savingsHead = ['Cell', 'Load', 'Compared with', 'Pairs', 'p50 ms', 'p50 saving', 'p95 ms', 'p95 saving', 'Peak memory MiB (p95)', 'Memory saving'];
  const stage = (arm) => find(PRIMARY_CELL, arm, 'probe').stages;
  const stageNames = [...new Set(ARMS.flatMap((arm) => Object.keys(stage(arm))))].filter((name) => name.endsWith('Ms'));

  return {
    primary: table(['32 MiB job', ...ARMS.map((arm) => NAMES[arm])], [
      ['One job, p50 ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'warm').ms.p50))],
      ['One job, p95 ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'warm').ms.p95))],
      ['Throughput, MiB/s', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'warm').mibPerSecond))],
      ['Four jobs, p50 ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'burst').ms.p50))],
      ['Four jobs, p95 ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'burst').ms.p95))],
      ['First job of a new process, median ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'cold').ms.p50))],
      ['CPU per job, p50 ms', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'warm').cpuMs.p50))],
      ['Peak memory of all processes, p95 MiB', ...ARMS.map((arm) => fixed(find(PRIMARY_CELL, arm, 'warm').peakRssMiB.p95))],
      ['Failed samples', ...ARMS.map((arm) => samples.filter((row) => row.cell === PRIMARY_CELL && row.arm === arm && !row.ok).length)],
    ]),
    warm: table(['Cell', 'Reader', 'n', 'p50 ms', 'p95 ms', 'MiB/s', 'Records/s', 'CPU p50 ms', 'Peak MiB p95', 'Failures', 'Timeouts'],
      each('warm', (entry) => [entry.ms.n, fixed(entry.ms.p50), fixed(entry.ms.p95), fixed(entry.mibPerSecond), entry.recordsPerSecond, fixed(entry.cpuMs.p50), fixed(entry.peakRssMiB.p95), entry.failures, entry.timeouts], [...cells, HELD_OUT_CELL])),
    savings: table(savingsHead, savings(versusBoth)),
    algorithm: table(savingsHead, savings(algorithm)),
    share: table(['Cell', 'Load', 'Saved in all, p50 ms', 'by the TypeScript control', 'further by Blood', 'Saved in all, p95 ms', 'by the TypeScript control', 'further by Blood'], algorithm.map((entry) => {
      const blood = find(entry.cell, 'blood', entry.phase);
      const parts = (q) => {
        const [from, middle, to] = [find(entry.cell, 'current', entry.phase).ms[q], find(entry.cell, 'control', entry.phase).ms[q], blood.ms[q]];
        return [fixed(from - to), percent((from - middle) / (from - to)), percent((middle - to) / (from - to))];
      };
      return [entry.cell, entry.phase === 'burst' ? 'four jobs' : 'one job', ...parts('p50'), ...parts('p95')];
    })),
    burst: table(['Cell', 'Reader', 'n', 'p50 ms', 'p95 ms', '1st job waits', '2nd', '3rd', '4th'],
      each('burst', (entry) => [entry.ms.n, fixed(entry.ms.p50), fixed(entry.ms.p95), ...entry.waitMsByPosition.map(({ p50 }) => fixed(p50))])),
    cold: table(['Cell', 'Reader', 'n', 'With process start, median ms (range)', 'Without Node start, median ms (range)'],
      each('cold', (entry) => [entry.ms.n, range(entry.ms), range(entry.fromEnqueueMs)])),
    memory: table(['Cell', 'Reader', 'Node p95 MiB', 'Blood process p95 MiB', 'Together p95 MiB', 'CPU Node ms', 'CPU Blood ms', 'Missed memory samples'],
      each('warm', (entry) => [fixed(entry.peakByProcessMiB.node.p95), entry.peakByProcessMiB.child ? fixed(entry.peakByProcessMiB.child.p95) : 'none', fixed(entry.peakRssMiB.p95), fixed(entry.cpuParts.nodeUserMs + entry.cpuParts.nodeSystemMs), fixed(entry.cpuParts.childOnCpuMs), entry.missedSamples])),
    stages: table(['Stage of the 32 MiB job, median ms', ...ARMS.map((arm) => NAMES[arm])], stageNames.map((name) => [`\`${name}\``, ...ARMS.map((arm) => (name in stage(arm) ? fixed(stage(arm)[name]) : '—'))])),
    overhead: table(['Cell', 'Reader', 'Timed inside, p50 ms', 'Not timed inside, p50 ms', 'Overhead'], cells.flatMap((cell) => ARMS.map((arm) => {
      const [probed, plain] = ['probe', 'probe-control'].map((phase) => find(cell, arm, phase).ms.p50);
      return [cell, NAMES[arm], fixed(probed), fixed(plain), percent(probed / plain - 1)];
    }))),
    idle: table(['Reader', 'CPU per idle second, ms', 'Peak MiB'], ARMS.map((arm) => [NAMES[arm], fixed(find(PRIMARY_CELL, arm, 'idle').cpuMs.p50), fixed(find(PRIMARY_CELL, arm, 'idle').peakRssMiB.p50)])),
    baseline: table(['Cell', 'Load', 'First baseline p50 / p95 ms', 'Again during the comparison p50 / p95 ms', 'p50 change'], cells.flatMap((cell) => ['warm', 'burst'].map((phase) => {
      const [old, now] = [before(cell, 'current', phase).ms, find(cell, 'current', phase).ms];
      return [cell, phase === 'burst' ? 'four jobs' : 'one job', `${fixed(old.p50)} / ${fixed(old.p95)}`, `${fixed(now.p50)} / ${fixed(now.p95)}`, percent(now.p50 / old.p50 - 1)];
    }))),
    profile: table(['First baseline, p50 ms', 'Read the bytes only', 'Read and split into lines', 'Decode and fold from memory', 'Whole job'], cells.map((cell) => [cell, ...['profile:read-only', 'profile:lines', 'profile:memory'].map((arm) => fixed(before(cell, arm, 'profile').ms.p50)), fixed(before(cell, 'current', 'warm').ms.p50)])),
    repeated: (() => {
      const again = [...new Set(samples.filter((row) => row.attempt === 2).map((row) => row.cell))];
      if (again.length === 0) return 'No cell had to be repeated.';
      return table(savingsHead, savings(comparisonsOf(samples.filter((row) => row.attempt === 1 && again.includes(row.cell)))));
    })(),
    rules: table(['Rule', 'Cell', 'Load', 'Compared with', 'Saving', '95% interval', 'Outcome'],
      rules.map((rule) => [rule.rule, rule.cell, rule.phase === 'burst' ? 'four jobs' : 'one job', NAMES[rule.versus], rule.saving ?? 'none', rule.interval?.join(' to ') ?? 'none', rule.outcome])),
    answers: table(['Suite', 'Cases', 'Wrong: control', 'Wrong: Blood'], manifest.answers.blood.map(({ suite, cases, differences }, index) => [suite, cases, manifest.answers.control[index].differences.length, differences.length])),
    faults: table(['Fault', 'What the caller saw', 'Contained'], manifest.faults.map(({ name, outcome, ok }) => [name, outcome, ok ? 'yes' : 'no'])),
    fixtures: table(['Cell', 'Harness', 'Files', 'MiB', 'Records', 'Model / tool / gate intervals', 'Result digest'], [...manifest.cells, ...manifest.heldOutCells].map((cell) => [
      cell.seed === SEED ? cell.id : `${cell.id}, seed ${cell.seed}`, cell.kind, cell.files.length, cell.bytes / 1024 ** 2, cell.records, Object.values(cell.result.intervals).join(' / '), `\`${cell.result.digest.slice(0, 16)}\``,
    ])),
  };
}

const block = (name) => new RegExp(`(<!-- table:${name} -->\\n)([\\s\\S]*?)(\\n<!-- /table -->)`);

/** Puts the tables between their markers. */
export function fillReport(text, tables) {
  return Object.entries(tables).reduce((filled, [name, body]) => {
    if (!block(name).test(filled)) throw new Error(`the report has no table ${name}`);
    return filled.replace(block(name), (_match, open, _old, close) => `${open}${body}${close}`);
  }, text);
}

export function checkReport(text, tables, verdict) {
  for (const [name, body] of Object.entries(tables)) {
    if (block(name).exec(text)?.[2] !== body) throw new Error(`the table ${name} of the report does not follow from the rows`);
  }
  if (!text.includes(`**Verdict: ${verdict}.**`)) throw new Error(`the report does not state the verdict ${verdict}`);
}

// ----------------------------------------------------------------- verify ---

/** Sources edited after the run are named, not refused: a comment may change, a measured file is then measured no more. */
const changedSources = ({ manifest }) => Object.entries(manifest.code.sha256)
  .filter(([path, hash]) => sha256(readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)))) !== hash).map(([path]) => path);

export function verify({ folder = HERE, report = REPORT } = {}) {
  const evidence = loadEvidence(folder);
  const decision = checkEvidence(evidence);
  const tables = tablesOf(evidence, decision);
  checkReport(readFileSync(report, 'utf8'), tables, decision.verdict);
  const changed = changedSources(evidence.results);
  const samples = measured(evidence.results.rows);
  return [
    `verified ${evidence.results.manifest.runId}: ${samples.length} samples, ${samples.filter((row) => !row.ok).length} failed, ${Object.keys(tables).length} tables; verdict ${decision.verdict}`,
    ...decision.reasons,
    ...(changed.length > 0 ? [`changed since the run: ${changed.join(', ')}`] : []),
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const evidence = loadEvidence();
  writeFileSync(REPORT, fillReport(readFileSync(REPORT, 'utf8'), tablesOf(evidence, checkEvidence(evidence))));
}
