/**
 * plan-usage/antigravity.ts — the Antigravity plan-usage collector (PAN-6055).
 *
 * Stub: reports Antigravity as not set up. PRD WI-13 (collector-muse-antigravity) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const antigravityCollector: PlanUsageCollector = {
  id: 'antigravity',
  collect: async () => [notConfigured('antigravity', 'Antigravity')],
};
