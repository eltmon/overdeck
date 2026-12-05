/**
 * plan-usage/access.ts — per-provider usage access (PAN-6055, D-4).
 *
 * Usage access gates a collector's local reads (another app's sign-in file,
 * or running another app). The stored `usage.access.<id>` wins; otherwise the
 * provider table's default applies: `allowed` for providers Overdeck already
 * launches agents with, `ask` for the rest.
 *
 * Runtime rule, in order: `denied` (any provider) → nothing is read, typed
 * keys included; `ask` on a provider whose collector reads locally → the
 * account asks for consent; otherwise the collector runs. A provider that
 * reads only a key the operator typed runs under `ask`, because typing the
 * key was the consent.
 */

import type { PlanUsageConfig } from './config.js';
import { isUsageProviderId, providerInfo } from './providers.js';

export type UsageAccess = 'allowed' | 'denied' | 'ask';
export type UsageAccessGate = 'run' | 'denied' | 'needs_consent';

export function resolveUsageAccess(id: string, config: Pick<PlanUsageConfig, 'access'>): UsageAccess {
  const stored = config.access[id];
  if (stored !== undefined) return stored;
  return isUsageProviderId(id) ? providerInfo(id).defaultAccess : 'ask';
}

export function accessGate(id: string, config: Pick<PlanUsageConfig, 'access'>): UsageAccessGate {
  const access = resolveUsageAccess(id, config);
  if (access === 'denied') return 'denied';
  if (access === 'ask' && (!isUsageProviderId(id) || providerInfo(id).localRead)) return 'needs_consent';
  return 'run';
}
