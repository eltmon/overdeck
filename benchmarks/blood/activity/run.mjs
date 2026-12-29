/**
 * PAN-7963: entry point of the offline Blood pilot for the transcript activity reader.
 *
 *   node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs MODE
 *
 * - `baseline` measures the shipped reader alone. It needs no Blood compiler.
 * - `compare` measures it again next to the TypeScript control and Blood.
 * - `verify` recomputes the published tables and the verdict from the stored rows.
 *
 * `compare` needs `--archive FILE`, the pinned Blood release archive; it checks
 * the SHA-256 and unpacks it into scratch. Nothing is installed.
 *
 * `--out DIR` (inside the managed scratch root) writes the evidence of a repeated
 * run there. Without it the evidence goes next to this file, once: stored
 * evidence is never overwritten. A repeated baseline is compared with the stored one.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { assertInside, CELLS, createScratch, describeCell, HELD_OUT_SEED, managedScratchRoot, materializeCell, SEED } from './fixtures.mjs';
import {
  activityDigest, ArmHost, CURRENT_ARM, describeCode, describeMachine, isolatedEnv, measureCell, orderedActivity, PLAN, readEvidence, storedRows, summarize, writeEvidence,
} from './metrics.mjs';
import { readTranscriptActivity } from '../../../src/lib/cloister/transcript-activity.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PROFILES = ['read-only', 'lines', 'memory'];
const PROFILE_RUNS = 20;

/** The corpus of one seed with the shipped reader's answers. */
export async function prepareCorpus(scratch, seed, cells = CELLS) {
  const corpus = [];
  for (const cell of cells) {
    const made = materializeCell(scratch, cell, seed);
    const activity = await readTranscriptActivity(made.query);
    corpus.push({ ...made, activity, digest: activityDigest(activity) });
  }
  return corpus;
}

export const describeResult = ({ activity, digest }) => ({
  digest, intervals: { model: activity.model.length, tool: activity.tool.length, gateCommand: activity.gateCommand.length },
});
export const describeCorpus = (corpus) => corpus.map(({ activity, digest, ...made }) => ({ ...describeCell(made), result: describeResult({ activity, digest }) }));
export const resultRows = (corpus) => corpus.map(({ id, seed, activity }) => ({ phase: 'result', cell: id, seed, activity: orderedActivity(activity) }));

/** A second pass that shares nothing but the seed: files made by another process, read by a new host. */
export async function reproduceCorpus(corpus, seed) {
  const scratch = createScratch();
  try {
    const again = JSON.parse(execFileSync(process.execPath, [join(HERE, 'fixtures.mjs'), scratch, String(seed)], { env: isolatedEnv(scratch), encoding: 'utf8' }));
    const host = new ArmHost(CURRENT_ARM, scratch);
    const checks = [];
    for (const made of again) {
      const first = corpus.find(({ id }) => id === made.id);
      const row = await host.batch([made.query]);
      checks.push({
        cell: made.id, seed,
        inputsMatch: JSON.stringify(made.files) === JSON.stringify(first.files),
        resultMatches: row.ok && row.jobs[0].digest === first.digest,
      });
    }
    await host.close();
    return checks;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function measureProfiles({ cell, query, digest, bytes, scratch, record }) {
  for (const variant of PROFILES) {
    const host = new ArmHost({ ...CURRENT_ARM, options: { variant } }, scratch);
    try {
      for (let run = -PLAN.warmups; run < PROFILE_RUNS * 2; run += 1) {
        const probed = run >= PROFILE_RUNS;
        if (probed && variant !== 'memory') break;
        const row = await host.batch([query], { probed });
        const ok = row.ok && (variant === 'memory' ? row.jobs[0].digest === digest : variant === 'lines' ? row.jobs[0].digest.lines > 0 : row.jobs[0].digest.bytes === bytes);
        record({ phase: run < 0 ? 'warmup' : probed ? 'profile-probe' : 'profile', cell, arm: `profile:${variant}`, block: run, position: 0, ...row, ok, ...(!ok && { error: row.error ?? 'wrong result' }) });
      }
    } finally {
      await host.close();
    }
  }
}

async function baseline(out) {
  const startedAt = new Date().toISOString();
  const machine = describeMachine();
  const code = describeCode(['fixtures.mjs', 'metrics.mjs', 'run.mjs']);
  if (code.readerChangedSinceBaseline.length > 0) throw new Error(`the reader changed since the planned baseline: ${code.readerChangedSinceBaseline}`);
  const runId = `baseline-${startedAt.replace(/[-:]|\.\d+/g, '')}`;
  const scratch = createScratch();
  const rows = [];
  try {
    const corpus = await prepareCorpus(scratch, SEED);
    const heldOut = await prepareCorpus(scratch, HELD_OUT_SEED);
    const reproduction = [...await reproduceCorpus(corpus, SEED), ...await reproduceCorpus(heldOut, HELD_OUT_SEED)];
    if (reproduction.some((check) => !check.inputsMatch || !check.resultMatches)) throw new Error(`the corpus is not reproducible: ${JSON.stringify(reproduction)}`);
    const record = (row) => rows.push({ runId, ...row });
    for (const { id: cell, query, digest, bytes } of corpus) {
      process.stderr.write(`[blood-activity] ${cell}\n`);
      await measureCell({ cell, query, expected: digest, arms: [CURRENT_ARM], scratch, seed: SEED, record });
      await measureProfiles({ cell, query, digest, bytes, scratch, record });
    }
    const cells = describeCorpus(corpus);
    const stored = storedRows(rows);
    const manifest = writeEvidence(out, 'baseline', {
      issue: 'PAN-7963', runId, mode: 'baseline', seed: SEED, heldOutSeed: HELD_OUT_SEED, startedAt, finishedAt: new Date().toISOString(),
      command: 'node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs baseline',
      code, machine, loadavgAtEnd: describeMachine().loadavg, plan: { ...PLAN, profileRuns: PROFILE_RUNS },
      cells, heldOutCells: describeCorpus(heldOut), reproduction, summary: summarize(stored, cells),
    }, [...resultRows(corpus), ...resultRows(heldOut), ...stored]);
    return manifest;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Same seed, same inputs, same answers: what two baseline runs must share. Timings may differ. */
export const identityOf = ({ cells, heldOutCells }) => [...cells, ...heldOutCells].map(({ id, seed, files, result }) => ({ id, seed, files, result }));

function requireAdmission() {
  if (process.env.OVERDECK_GATE_ADMITTED === '1') return;
  process.stderr.write('refused: this mode is heavy. Start it with node scripts/gate-admitted.mjs chain:blood-activity -- node --import tsx benchmarks/blood/activity/run.mjs MODE\n');
  process.exit(2);
}

const MODES = {
  baseline: async (out) => {
    requireAdmission();
    if (out === HERE && existsSync(join(HERE, 'baseline.json'))) throw new Error('baseline.json exists and is never overwritten; use --out for a repeated run');
    const manifest = await baseline(out);
    if (out === HERE) return `recorded ${manifest.runId}`;
    if (JSON.stringify(identityOf(manifest)) !== JSON.stringify(identityOf(readEvidence(HERE, 'baseline').manifest))) throw new Error('the repeated run has other inputs or results than the stored baseline');
    return `recorded ${manifest.runId}; every input and result digest equals the stored baseline`;
  },
  compare: async (out, { archive }) => {
    requireAdmission();
    if (existsSync(join(out, 'results.json'))) throw new Error('results.json exists and is never overwritten; use --out for a repeated run');
    return (await import('./compare.mjs')).compare(out, { archive });
  },
  verify: async () => (await import('./report.mjs')).verify(),
};

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, archive: { type: 'string' } } });
  const [mode] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(MODES, mode)) {
    process.stderr.write(`unsupported mode ${JSON.stringify(mode ?? '')}; use one of: ${Object.keys(MODES).join(', ')}\n`);
    process.exit(2);
  }
  try {
    const out = values.out ? assertInside(managedScratchRoot(), values.out) : HERE;
    process.stdout.write(`${await MODES[mode](out, values)}\n`);
  } catch (error) {
    process.stderr.write(`${mode} failed: ${error.message}\n`);
    process.exit(1);
  }
}

// Not awaited: the modes import this module back, and would wait for it to finish.
if (process.argv[1] === fileURLToPath(import.meta.url)) void main();
