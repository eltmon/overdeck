/**
 * Preflight for the native arm (PAN-7964 WI-4).
 *
 *   node --import tsx benchmarks/blood/search/compare.mjs    prints the go or no-go entry
 *
 * It recomputes the decision from the raw ceiling rows, so an edited or missing
 * decision.json cannot open the native build. A refusal names what was not run
 * and carries no native number.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { decisionFromEvidence, loadCeiling } from './control.mjs';

const refuse = (status, reason, decision) => ({
  native: 'not run',
  status,
  reason,
  ceilingRunId: decision?.ceilingRunId ?? null,
  skipped: ['Blood toolchain download', 'native build', 'native parity and fault tests', 'native timings'],
});

export function preflight(directory = import.meta.dirname) {
  let stored;
  let evidence;
  try {
    stored = JSON.parse(readFileSync(join(directory, 'decision.json'), 'utf8'));
    evidence = loadCeiling(directory);
  } catch (error) {
    const missing = error.code === 'ENOENT';
    return refuse(missing ? 'missing evidence' : 'invalid evidence', missing ? 'the ceiling or its decision is missing' : 'the stored decision is not valid JSON');
  }
  let decision;
  try {
    decision = JSON.parse(JSON.stringify(decisionFromEvidence(evidence)));
  } catch (error) {
    return refuse('invalid evidence', error.message);
  }
  if (JSON.stringify(decision) !== JSON.stringify(stored)) return refuse('invalid evidence', 'decision.json does not match the raw ceiling rows', decision);
  if (!decision.proceed) return refuse('rejected', decision.reason, decision);
  return { native: 'allowed', status: 'approved', reason: decision.reason, ceilingRunId: decision.ceilingRunId };
}

/** Run `build` only after an approved preflight. Nothing native is loaded before that. */
export async function compareNative({ directory, build }) {
  const entry = preflight(directory);
  if (entry.native !== 'allowed') return entry;
  return build(entry);
}

if (process.argv[1] === import.meta.filename) {
  const entry = await compareNative({ build: () => { throw new Error('approved, but this experiment has no native bridge: write native/ and bridge.mjs first'); } });
  process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
}
