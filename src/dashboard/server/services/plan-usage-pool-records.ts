/**
 * The pool's pure rules for the plan-usage service (PAN-6054), moved out of
 * `plan-usage-service.ts` by PAN-7440: the routing order of the accounts, whether
 * routing needs their usage, and one account's record.
 */
import type { PoolAccount } from '../../../lib/cliproxy-pool.js';
import { codexPlanLabel } from '../../../lib/plan-usage/codex.js';
import { PLAN_USAGE_KEEP_GOOD_MS, failAccount, type AccountRecord } from './plan-usage-records.js';

/** 1-based order by descending priority among a provider's enabled accounts; null without a priority. */
export function routingRanks(accounts: readonly PoolAccount[]): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const provider of ['claude', 'codex']) {
    const ranked = accounts
      .filter((account) => account.provider === provider && !account.disabled && account.priority !== null)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    ranked.forEach((account, index) => ranks.set(account.name, index + 1));
  }
  return ranks;
}

/** A ranked provider has 2+ enabled accounts, so reset-first routing needs fresh usage. */
export function routingNeedsUsage(accounts: readonly PoolAccount[]): boolean {
  return ['claude', 'codex'].some((provider) =>
    accounts.filter((account) => account.provider === provider && !account.disabled).length >= 2);
}

export function poolRecord(account: PoolAccount, rank: number | null, checkedAt: number, prev: AccountRecord | undefined): AccountRecord {
  const provider = account.provider as 'claude' | 'codex';
  const record: AccountRecord = {
    key: `${provider}:pool:${account.name}`,
    provider,
    label: account.name.replace(/\.json$/, ''),
    email: account.email,
    isNative: false,
    plan: provider === 'codex' ? codexPlanLabel(account.plan).plan : account.plan,
    routingRank: rank,
    status: 'ok',
    error: null,
    source: 'pool',
    checkedAt: prev?.checkedAt ?? null,
    good: prev?.good ?? null,
    keepGoodMs: PLAN_USAGE_KEEP_GOOD_MS,
    fetching: false,
    identity: null,
    needsSignIn: false,
  };
  if (account.disabled) {
    record.status = 'unavailable';
    record.error = 'Disabled in CLIProxy';
  } else if (account.error !== null) {
    failAccount(record, account.error, Number(/^HTTP (\d{3}) from provider$/.exec(account.error)?.[1] ?? 0));
  } else if (account.usage) {
    record.checkedAt = checkedAt;
    record.good = { ...account.usage, at: checkedAt };
  }
  return record;
}
