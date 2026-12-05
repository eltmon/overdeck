/**
 * plan-usage/plan-capacity.ts — per-provider plan facts (PAN-6054, FR-14).
 *
 * Each provider's display name and "Manage usage" URL, derived from the
 * provider facts table (`providers.ts`, PAN-6055). `source` says how the URL
 * is known: `published` (a vendor or an open-source client documents it) or
 * `inferred` (observed in the vendor's web app); null when there is no URL.
 * S3 adds capacity weights to this table.
 */

import { PLAN_USAGE_PROVIDER_TABLE, type UsageProviderId } from './providers.js';

export interface PlanUsageProviderInfo {
  id: UsageProviderId;
  name: string;
  manageUsageUrl: string | null;
  source: 'published' | 'inferred' | null;
}

export const PLAN_USAGE_PROVIDERS: readonly PlanUsageProviderInfo[] = PLAN_USAGE_PROVIDER_TABLE.map(
  ({ id, name, manageUsageUrl, urlSource }) => ({ id, name, manageUsageUrl, source: urlSource }),
);
