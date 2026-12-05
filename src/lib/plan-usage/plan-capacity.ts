/**
 * plan-usage/plan-capacity.ts — per-provider plan facts (PAN-6054, FR-14).
 *
 * S1 holds each provider's display name and "Manage usage" URL. `source`
 * says how the URL is known: `published` (a vendor or an open-source client
 * documents it) or `inferred` (observed in the vendor's web app). S3 adds
 * capacity weights to this table.
 */

export interface PlanUsageProviderInfo {
  id: 'claude' | 'codex';
  name: string;
  manageUsageUrl: string;
  source: 'published' | 'inferred';
}

export const PLAN_USAGE_PROVIDERS: readonly PlanUsageProviderInfo[] = [
  { id: 'claude', name: 'Claude', manageUsageUrl: 'https://claude.ai/settings/usage', source: 'inferred' },
  { id: 'codex', name: 'Codex', manageUsageUrl: 'https://chatgpt.com/#settings/Usage', source: 'published' },
];
