/**
 * plan-usage/antigravity.ts — the Antigravity plan-usage row (PAN-6055 WI-13, D-5).
 *
 * Antigravity's plan pools are readable only through its Google sign-in,
 * which Overdeck's terms rule forbids using; Overdeck runs Antigravity with a
 * Gemini API key or Agent Platform credentials, which have no plan limits.
 * So this collector never runs `agy`: it only looks the binary up, and shows
 * an explicit "no plan limits" row when it is installed.
 */

import { notConfigured, unavailableAccount, type CollectedAccount, type CollectorContext, type PlanUsageCollector } from './collector.js';

export const ANTIGRAVITY_NO_LIMITS = 'Overdeck runs Antigravity with a Gemini API key, which has no plan limits';

async function collectAntigravity(ctx: CollectorContext): Promise<CollectedAccount[]> {
  if ((await ctx.resolveBinary('antigravity')) === null) return [notConfigured('antigravity', 'Antigravity')];
  return [unavailableAccount({ key: 'antigravity:native', label: 'Antigravity', source: 'cli' }, ANTIGRAVITY_NO_LIMITS)];
}

export const antigravityCollector: PlanUsageCollector = {
  id: 'antigravity',
  collect: collectAntigravity,
};
