/**
 * plan-usage/codex-account-rpc.ts — Codex account requests through a
 * short-lived `codex app-server` (PAN-6058).
 *
 * Each call starts an app-server (`initialize` only, no thread, no turn),
 * sends one account request and stops it, so it is a probe, not an agent
 * session. The default manager uses the native `CODEX_HOME`, so both calls act
 * on `codex:native` only:
 *
 *   - `readCodexAccountRateLimits` → `account/rateLimits/read`: the rate
 *     limits plus the banked reset credits (`rateLimitResetCredits`).
 *   - `consumeCodexResetCredit` → `account/rateLimitResetCredit/consume
 *     { idempotencyKey }`: redeem one reset credit. The backend picks the
 *     credit; a retry with the same key never consumes a second one.
 *
 * Under Vitest the default manager refuses to spawn, so a test that forgets
 * the `createManager` seam fails instead of reaching the live account. Nothing
 * here logs tokens, account ids or credit ids.
 */
import { homedir } from 'node:os';
import type { PlanUsageResetCreditOption, PlanUsageResetCredits } from '@overdeck/contracts';

import { CodexAppServerManager } from '../codex/app-server-manager.js';
import { parseCodexRateLimitSnapshot, type CodexUsageReading } from './codex.js';

export const CODEX_ACCOUNT_RPC_TIMEOUT_MS = 20_000;

export interface CodexAccountRpcDeps {
  /** Test seam: build the manager; production: new CodexAppServerManager({ cwd: homedir(), requestTimeoutMs: CODEX_ACCOUNT_RPC_TIMEOUT_MS, hideWindow: true }). */
  createManager: () => Pick<CodexAppServerManager, 'start' | 'request' | 'stop'>;
}

export interface CodexAccountReading {
  rateLimits: CodexUsageReading | null;
  /** The unparsed rate-limit snapshot, in the shape a Codex live drop carries; null when absent. */
  rawRateLimits: unknown;
  resetCredits: PlanUsageResetCredits | null;
}

export type CodexRedeemOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

const REDEEM_OUTCOMES: readonly CodexRedeemOutcome[] = ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'];
const IDEMPOTENCY_KEY = /^[0-9a-f-]{36}$/i;
const DEFAULT_OPTION_LABEL = 'Rate-limit reset';

function defaultCreateManager(): Pick<CodexAppServerManager, 'start' | 'request' | 'stop'> {
  if (process.env.VITEST) throw new Error('codex-account-rpc: inject createManager in tests');
  return new CodexAppServerManager({ cwd: homedir(), requestTimeoutMs: CODEX_ACCOUNT_RPC_TIMEOUT_MS, hideWindow: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Epoch seconds (or milliseconds) and ISO strings become ISO; anything else is null. */
function toIso(value: unknown): string | null {
  if (typeof value === 'string') return Number.isNaN(Date.parse(value)) ? null : new Date(Date.parse(value)).toISOString();
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}

function earlier(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) < Date.parse(a) ? b : a;
}

/**
 * Map the app-server's `rateLimitResetCredits` summary. The count comes from
 * the summary; expiries and options come from the `available` credits. When
 * the list is missing the count is known but its details are not.
 */
export function parseCodexResetCredits(summary: unknown, nowMs: number): PlanUsageResetCredits | null {
  if (!isRecord(summary) || typeof summary.availableCount !== 'number' || !Number.isFinite(summary.availableCount)) return null;
  const availableCount = summary.availableCount;
  const checkedAt = new Date(nowMs).toISOString();
  if (!Array.isArray(summary.credits)) {
    const options: PlanUsageResetCreditOption[] = availableCount > 0
      ? [{ kind: 'other', label: DEFAULT_OPTION_LABEL, availableCount, expiresAt: null }]
      : [];
    return { availableCount, nextExpiresAt: null, redeemable: true, checkedAt, options };
  }
  const byLabel = new Map<string, { count: number; expiresAt: string | null }>();
  let nextExpiresAt: string | null = null;
  for (const credit of summary.credits) {
    if (!isRecord(credit) || credit.status !== 'available') continue;
    const expiresAt = toIso(credit.expiresAt);
    nextExpiresAt = earlier(nextExpiresAt, expiresAt);
    const label = typeof credit.title === 'string' && credit.title !== '' ? credit.title : DEFAULT_OPTION_LABEL;
    const option = byLabel.get(label) ?? { count: 0, expiresAt: null };
    byLabel.set(label, { count: option.count + 1, expiresAt: earlier(option.expiresAt, expiresAt) });
  }
  const options: PlanUsageResetCreditOption[] = [...byLabel].map(([label, option]) => ({
    kind: label === 'Full reset' ? 'full' : 'other',
    label,
    availableCount: option.count,
    expiresAt: option.expiresAt,
  }));
  return { availableCount, nextExpiresAt, redeemable: true, checkedAt, options };
}

async function withManager<T>(deps: Partial<CodexAccountRpcDeps> | undefined, fn: (manager: Pick<CodexAppServerManager, 'request'>) => Promise<T>): Promise<T> {
  const manager = (deps?.createManager ?? defaultCreateManager)();
  try {
    await manager.start();
    return await fn(manager);
  } finally {
    manager.stop();
  }
}

/** Read the native Codex login's rate limits and banked reset credits. */
export async function readCodexAccountRateLimits(deps?: Partial<CodexAccountRpcDeps>): Promise<CodexAccountReading> {
  return withManager(deps, async (manager) => {
    const result = await manager.request('account/rateLimits/read', undefined, CODEX_ACCOUNT_RPC_TIMEOUT_MS);
    if (!isRecord(result)) return { rateLimits: null, rawRateLimits: null, resetCredits: null };
    const byId = isRecord(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId.codex : undefined;
    const raw = isRecord(byId) ? byId : isRecord(result.rateLimits) ? result.rateLimits : null;
    return {
      rateLimits: parseCodexRateLimitSnapshot(raw),
      rawRateLimits: raw,
      resetCredits: parseCodexResetCredits(result.rateLimitResetCredits, Date.now()),
    };
  });
}

/** Redeem one Codex reset credit. The same key on a retry never consumes a second credit. */
export async function consumeCodexResetCredit(idempotencyKey: string, deps?: Partial<CodexAccountRpcDeps>): Promise<CodexRedeemOutcome> {
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new Error('invalid idempotency key');
  return withManager(deps, async (manager) => {
    const result = await manager.request('account/rateLimitResetCredit/consume', { idempotencyKey }, CODEX_ACCOUNT_RPC_TIMEOUT_MS);
    const outcome = isRecord(result) ? result.outcome : undefined;
    if (typeof outcome !== 'string' || !(REDEEM_OUTCOMES as readonly string[]).includes(outcome)) {
      throw new Error('unexpected reset outcome');
    }
    return outcome as CodexRedeemOutcome;
  });
}
