import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { decideNative, decisionFromEvidence, loadCeiling } from './control.mjs';

const saving = (relative, relativeCi = [relative - 0.02, relative + 0.02]) => ({ relative, relativeCi });
const savings = (p50, p95 = p50) => ({ p50: saving(p50), p95: saving(p95) });
const control = (overBaseline, replayOver, parity = true) => ({ parity, overBaseline: savings(overBaseline), replayOver });

describe('native decision', () => {
  it('stops at a losing ceiling and says no control was built', () => {
    const decision = decideNative({ ceiling: savings(0.2) });
    assert.equal(decision.proceed, false);
    assert.match(decision.reason, /upper bound is below/);
    assert.match(decision.optimizedControl, /not built/);
    // A good control cannot reopen a losing ceiling.
    assert.equal(decideNative({ ceiling: savings(0.2), control: control(0.1, savings(0.5)) }).proceed, false);
  });

  it('proceeds only when replay still saves 30% over the faster TypeScript arm', () => {
    const decision = decideNative({ ceiling: savings(0.6), control: control(0.3, savings(0.4)) });
    assert.equal(decision.proceed, true);
    assert.equal(decision.comparedWith, 'control');
    assert.match(decision.reason, /saves 40\.0%/);
    assert.equal(decideNative({ ceiling: savings(0.6), control: control(0.5, savings(0.29)) }).proceed, false);
  });

  it('compares with the product when the control is slower', () => {
    const decision = decideNative({ ceiling: savings(0.5), control: control(-0.1, savings(0.6)) });
    assert.equal(decision.comparedWith, 'baseline');
    assert.match(decision.reason, /saves 50\.0%/);
  });

  it('refuses a missing control, a control that fails parity and unmeasurable extraction', () => {
    assert.equal(decideNative({ ceiling: savings(0.6) }).optimizedControl, 'missing');
    assert.equal(decideNative({ ceiling: savings(0.6), control: control(0.3, savings(0.4), false) }).optimizedControl, 'failed parity');
    assert.match(decideNative({ ceiling: savings(0.6), control: control(0.3, savings(0.01, 0.4)) }).reason, /not measurable/);
    for (const input of [{ ceiling: savings(0.6) }, { ceiling: savings(0.6), control: control(0.3, savings(0.4), false) }]) {
      assert.equal(decideNative(input).proceed, false);
    }
  });
});

describe('stored decision', () => {
  it('is what the raw ceiling rows give', () => {
    const stored = JSON.parse(readFileSync(join(import.meta.dirname, 'decision.json'), 'utf8'));
    assert.deepEqual(stored, JSON.parse(JSON.stringify(decisionFromEvidence(loadCeiling()))));
    assert.equal(stored.proceed, false);
  });

  it('refuses altered rows and an altered summary', () => {
    const evidence = loadCeiling();
    assert.throws(() => decisionFromEvidence({ ...evidence, packedRows: Buffer.concat([evidence.packedRows, Buffer.from('x')]) }), /recorded hash/);
    const summary = JSON.parse(evidence.summaryText);
    summary.savings[summary.decision.workload].p95.relative = 0.9;
    assert.throws(() => decisionFromEvidence({ ...evidence, summaryText: JSON.stringify(summary) }), /does not match its raw rows/);
  });
});
