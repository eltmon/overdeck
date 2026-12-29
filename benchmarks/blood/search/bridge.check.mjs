/** The native bridge was not built, so these checks hold the door shut (PAN-7964 WI-4). */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';

import { compareNative, preflight } from './compare.mjs';
import { decideNative, decisionFromEvidence } from './control.mjs';
import { sha256 } from './corpus.mjs';
import { decodeRows, encodeRows } from './metrics.mjs';
import { summarizeCeiling } from './oracle.mjs';

const root = mkdtempSync(join(tmpdir(), 'blood-bridge-check-'));
after(() => rmSync(root, { recursive: true, force: true }));
const FILES = ['ceiling.json', 'ceiling.jsonl.gz', 'decision.json'];

function copyEvidence(files = FILES) {
  const directory = mkdtempSync(join(root, 'evidence-'));
  for (const name of files) copyFileSync(join(import.meta.dirname, name), join(directory, name));
  return directory;
}

async function assertRefused(directory, status) {
  const build = mock.fn();
  const entry = await compareNative({ directory, build });
  assert.equal(build.mock.callCount(), 0);
  assert.equal(entry.native, 'not run');
  assert.equal(entry.status, status);
  assert.ok(entry.skipped.includes('native timings'));
  // The entry explains a refusal; it must not carry anything that looks like a native measurement.
  assert.doesNotMatch(JSON.stringify(entry), /Ns"|medianNs|p95Ns|durationNs/);
  return entry;
}

describe('native preflight', () => {
  it('rejects the measured ceiling, twice with the same entry', async () => {
    const entry = await assertRefused(copyEvidence(), 'rejected');
    assert.match(entry.reason, /below the required 30\.0%/);
    assert.deepEqual(entry, preflight());
  });

  it('refuses when any evidence file is missing', async () => {
    for (const missing of FILES) await assertRefused(copyEvidence(FILES.filter((name) => name !== missing)), 'missing evidence');
  });

  it('refuses a decision edited to say proceed', async () => {
    const directory = copyEvidence();
    const path = join(directory, 'decision.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), proceed: true }));
    await assertRefused(directory, 'invalid evidence');
    writeFileSync(path, '{');
    await assertRefused(directory, 'invalid evidence');
  });

  it('refuses edited ceiling rows', async () => {
    const directory = copyEvidence();
    writeFileSync(join(directory, 'ceiling.jsonl.gz'), 'x');
    await assertRefused(directory, 'invalid evidence');
  });

  it('refuses a winning ceiling that has no measured TypeScript control', async () => {
    // Make replay five times faster in otherwise real rows, and rebuild a consistent evidence set from them.
    const directory = copyEvidence();
    const rows = decodeRows(readFileSync(join(directory, 'ceiling.jsonl.gz')))
      .map((row) => (row.arm === 'replay' ? { ...row, durationNs: row.durationNs / 5 } : row));
    const packedRows = encodeRows(rows);
    const stored = JSON.parse(readFileSync(join(directory, 'ceiling.json'), 'utf8'));
    const summaryText = JSON.stringify({ ...stored, ...summarizeCeiling(rows), rowsFile: { ...stored.rowsFile, sha256: sha256(packedRows) } });
    const decision = decisionFromEvidence({ summaryText, packedRows });
    writeFileSync(join(directory, 'ceiling.jsonl.gz'), packedRows);
    writeFileSync(join(directory, 'ceiling.json'), summaryText);
    writeFileSync(join(directory, 'decision.json'), JSON.stringify(decision));
    assert.equal(decision.optimizedControl, 'missing');
    assert.match((await assertRefused(directory, 'rejected')).reason, /no optimized TypeScript control/);
    assert.equal(decideNative({ ceiling: decision.replayOverBaseline }).proceed, false);
  });

  it('leaves no native source or toolchain in the experiment', () => {
    assert.equal(existsSync(join(import.meta.dirname, 'native')), false);
  });
});
