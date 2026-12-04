import { formatUsd, type MemoryIdentity } from '@overdeck/contracts';
import { queryMemoryExtractionCostUsd } from '../../overdeck/cost-sync.js';
import { updateMemoryHealth, type MemoryHealthUpdate } from '../health.js';
import {
  getExtractionProvider,
  resolveExtractionProviderSelection,
} from './registry.js';
import {
  isExtractionProviderAuthError,
  type ExtractionProviderOptions,
  type ExtractionProviderResult,
  type ExtractionProviderSelection,
  type MemoryProviderSettings,
} from './types.js';

const DEFAULT_DAILY_CAP_USD = 5;

export type MemoryExtractionPolicyResult<T> =
  | { status: 'extracted'; result: ExtractionProviderResult<T>; provider: string }
  | { status: 'skipped'; reason: 'cost-cap' }
  | { status: 'dropped'; reason: 'extraction-failed'; error: unknown };

export interface MemoryExtractionPolicyOptions extends ExtractionProviderOptions {
  identity: MemoryIdentity;
  settings?: MemoryProviderSettings | null;
  perDayCostCapUsd?: number;
}

export interface MemoryExtractionPolicyDeps {
  selection?: ExtractionProviderSelection;
  getDailySpendUsd?: (identity: MemoryIdentity) => number | Promise<number>;
  recordHealth?: (identity: MemoryIdentity, input: MemoryHealthUpdate) => Promise<void>;
}

export async function extractWithProviderPolicy<T>(
  prompt: string,
  jsonSchema: unknown,
  options: MemoryExtractionPolicyOptions,
  deps: MemoryExtractionPolicyDeps = {},
): Promise<MemoryExtractionPolicyResult<T>> {
  const selection = deps.selection ?? await resolveExtractionProviderSelection(options.settings ?? null);
  const cap = options.perDayCostCapUsd ?? options.settings?.perDayCostCapUsd ?? DEFAULT_DAILY_CAP_USD;
  const spend = await (deps.getDailySpendUsd ?? getTodayMemoryExtractionSpendUsd)(options.identity);
  const recordHealth = deps.recordHealth ?? updateMemoryHealth;

  if (cap > 0 && spend >= cap) {
    await recordHealth(options.identity, {
      status: 'degraded',
      reason: 'cost-cap',
      detail: `daily memory extraction cap ${formatUsd(cap)} reached (spend ${formatUsd(spend)})`,
      success: false,
    });
    return { status: 'skipped', reason: 'cost-cap' };
  }

  const attempts = [
    { provider: selection.provider, model: selection.model },
    ...selection.fallbackChain,
  ].slice(0, 2);
  let lastError: unknown;

  for (const attempt of attempts) {
    try {
      const provider = getExtractionProvider(attempt.provider);
      const result = await provider.extract<T>(prompt, jsonSchema, { ...options, model: attempt.model });
      await recordHealth(options.identity, { status: 'healthy', success: true });
      return { status: 'extracted', result, provider: attempt.provider };
    } catch (error) {
      lastError = error;
    }
  }

  const reason = isExtractionProviderAuthError(lastError) ? 'provider-auth-failed' : 'extraction-failed';
  await recordHealth(options.identity, { status: 'failing', reason, detail: describeExtractionError(lastError, selection), success: false });
  return { status: 'dropped', reason: 'extraction-failed', error: lastError };
}

/**
 * Render the provider failure into a short, operator-readable cause that names
 * the provider/model that was tried. This is surfaced verbatim in the dashboard
 * so the operator can see *why* extraction is failing without server logs.
 */
function describeExtractionError(error: unknown, selection: ExtractionProviderSelection): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'unknown error');
  const message = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
  return `${selection.provider}/${selection.model}: ${message}`;
}

export async function getTodayMemoryExtractionSpendUsd(identity: Pick<MemoryIdentity, 'issueId' | 'workspaceId'>): Promise<number> {
  return queryMemoryExtractionCostUsd({
    // Cost query is issue-keyed; a null issueId (main/scratch workspace turn,
    // PRD D-6) falls back to workspaceId, matching recordExtractionCost.
    issueId: identity.issueId ?? identity.workspaceId,
    startTs: startOfLocalDayIso(),
  });
}

function startOfLocalDayIso(): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}
