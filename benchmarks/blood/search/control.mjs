/**
 * Decide whether a native extractor may be built (PAN-7964 WI-3).
 *
 *   node --import tsx benchmarks/blood/search/control.mjs    rewrites decision.json from the stored ceiling
 *
 * The measured ceiling is a stop, so the plan asks for this calculation only and
 * no optimized TypeScript extractor. If a later ceiling allows more work, the
 * decision stays "no" until such a control has been measured.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { sha256 } from './corpus.mjs';
import { decodeRows } from './metrics.mjs';
import { decideCeiling, REQUIRED_SAVING, summarizeCeiling } from './oracle.mjs';

const percent = (value) => `${(value * 100).toFixed(1)}%`;

/**
 * `ceiling` is savings of replay over the product. `control`, once measured, is
 * `{ parity, overBaseline, replayOver }`: whether it matched the oracle, its own
 * savings over the product, and what replay still saves over it.
 */
export function decideNative({ ceiling, control }) {
  const bound = decideCeiling(ceiling);
  const decision = (proceed, comparedWith, reason) => ({ proceed, comparedWith, requiredP95Saving: REQUIRED_SAVING, reason });
  if (!bound.proceed) return { ...decision(false, 'baseline', bound.reason), optimizedControl: 'not built: the ceiling already rules out the required saving' };
  if (!control) return { ...decision(false, 'baseline', `${bound.reason}, but no optimized TypeScript control was measured`), optimizedControl: 'missing' };
  if (!control.parity) return { ...decision(false, 'baseline', 'the optimized TypeScript control differs from the oracle'), optimizedControl: 'failed parity' };
  const comparedWith = control.overBaseline.p95.relative > 0 ? 'control' : 'baseline';
  const remaining = comparedWith === 'control' ? control.replayOver : ceiling;
  const built = { optimizedControl: 'measured' };
  if (remaining.p50.relativeCi[0] <= 0) {
    return { ...decision(false, comparedWith, `extraction time is not measurable against the faster TypeScript arm (${comparedWith})`), ...built };
  }
  const saving = remaining.p95.relative;
  const proceed = saving >= REQUIRED_SAVING;
  return {
    ...decision(proceed, comparedWith, `free extraction saves ${percent(saving)} of primary p95 over the faster TypeScript arm (${comparedWith}); ${percent(REQUIRED_SAVING)} is required`),
    ...built,
  };
}

/** Rebuild the decision from raw rows. A stored summary that disagrees with them is refused. */
export function decisionFromEvidence({ summaryText, packedRows }) {
  const stored = JSON.parse(summaryText);
  if (sha256(packedRows) !== stored.rowsFile.sha256) throw new Error('ceiling rows do not match their recorded hash');
  const { savings, decision } = summarizeCeiling(decodeRows(packedRows));
  if (JSON.stringify(savings) !== JSON.stringify(stored.savings)) throw new Error('ceiling summary does not match its raw rows');
  const ceiling = savings[decision.workload];
  return {
    schema: 1,
    ceilingRunId: stored.manifest.runId,
    ceilingSha256: sha256(summaryText),
    workload: decision.workload,
    replayOverBaseline: ceiling,
    ...decideNative({ ceiling }),
  };
}

export const loadCeiling = (directory = import.meta.dirname) => ({
  summaryText: readFileSync(join(directory, 'ceiling.json'), 'utf8'),
  packedRows: readFileSync(join(directory, 'ceiling.jsonl.gz')),
});

if (process.argv[1] === import.meta.filename) {
  const decision = decisionFromEvidence(loadCeiling());
  writeFileSync(join(import.meta.dirname, 'decision.json'), `${JSON.stringify(decision, null, 2)}\n`);
  process.stdout.write(`${decision.proceed ? 'proceed' : 'stop'}: ${decision.reason}\n`);
}
