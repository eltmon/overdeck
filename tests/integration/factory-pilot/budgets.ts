/**
 * PAN-6523: budget slice. Drives the real parseRunBudget, hasLimits and
 * evaluateScope (src/lib/cloister/factory-limits.ts) — a pure contract with
 * no file, process or network I/O, so nothing here needs a fake boundary.
 * See docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 */
import { evaluateScope, hasLimits, parseRunBudget, type ScopeUsage } from '../../../src/lib/cloister/factory-limits.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
/** A key `parseRunBudget` never recognizes; carries the sentinel as a token would. */
const UNKNOWN_FIELD = `unknown-${SENTINEL}`;

function usage(overrides: Partial<ScopeUsage> & { now: number }): ScopeUsage {
  return { settled: 0, inFlight: 0, estimate: 0, isRetry: false, retriesUsed: 0, ...overrides };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

function enabledChecks(now: number): SliceCheck[] {
  const spendLimit = parseRunBudget({ max_usd: 5 });
  const spendFindings = spendLimit.ok ? evaluateScope(spendLimit, usage({ now, settled: 5 })) : [];
  const spendExhaustedHolds: SliceCheck =
    spendLimit.ok && spendFindings.some((f) => f.reason === 'spend-exhausted')
      ? { name: 'spend-exhausted-holds', status: 'pass' }
      : { name: 'spend-exhausted-holds', status: 'fail', detail: JSON.stringify(spendFindings.map((f) => f.reason)) };

  const retriesLimit = parseRunBudget({ max_retries: 1 });
  const retriesFindings = retriesLimit.ok ? evaluateScope(retriesLimit, usage({ now, isRetry: true, retriesUsed: 1 })) : [];
  const retriesExhaustedHolds: SliceCheck =
    retriesLimit.ok && retriesFindings.some((f) => f.reason === 'retries-exhausted')
      ? { name: 'retries-exhausted-holds', status: 'pass' }
      : { name: 'retries-exhausted-holds', status: 'fail', detail: JSON.stringify(retriesFindings.map((f) => f.reason)) };

  const unknownLimit = parseRunBudget({ [UNKNOWN_FIELD]: 1 });
  const unknownFindings = evaluateScope(unknownLimit, usage({ now }));
  const unknownKeyUnreadable: SliceCheck =
    !unknownLimit.ok && unknownLimit.field === UNKNOWN_FIELD && unknownFindings.length === 1 && unknownFindings[0]!.reason === 'limits-unreadable'
      ? { name: 'unknown-key-unreadable', status: 'pass' }
      : { name: 'unknown-key-unreadable', status: 'fail', detail: unknownLimit.ok ? 'parsed' : 'wrong-field' };

  const underLimit = parseRunBudget({ max_usd: 100 });
  const underFindings = underLimit.ok ? evaluateScope(underLimit, usage({ now, settled: 10 })) : [{ reason: 'limits-unreadable' as const, detail: {} }];
  const underLimitAdmits: SliceCheck =
    underLimit.ok && underFindings.length === 0
      ? { name: 'under-limit-admits', status: 'pass' }
      : { name: 'under-limit-admits', status: 'fail', detail: JSON.stringify(underFindings.map((f) => f.reason)) };

  return [spendExhaustedHolds, retriesExhaustedHolds, unknownKeyUnreadable, underLimitAdmits];
}

function disabledChecks(now: number): SliceCheck[] {
  const emptyLimit = parseRunBudget({});
  const noLimits = emptyLimit.ok && !hasLimits(emptyLimit.limits);
  const findings = emptyLimit.ok ? evaluateScope(emptyLimit, usage({ now, settled: 1_000_000 })) : [{ reason: 'limits-unreadable' as const, detail: {} }];

  const emptyLimitsNoFindings: SliceCheck =
    noLimits && findings.length === 0
      ? { name: 'empty-limits-no-findings', status: 'pass' }
      : { name: 'empty-limits-no-findings', status: 'fail', detail: JSON.stringify(findings.map((f) => f.reason)) };

  return [emptyLimitsNoFindings];
}

export const budgetsSlice: PilotSlice = {
  name: 'budgets',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabled = enabledChecks(ctx.now);
    const disabled = disabledChecks(ctx.now);
    assertNoSentinelLeak([...enabled, ...disabled]);
    return { slice: 'budgets', enabled, disabled, sideEffects: {} };
  },
};
