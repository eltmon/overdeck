/**
 * plan-usage/muse.ts — the Muse plan-usage collector (PAN-6055).
 *
 * Stub: reports Muse as not set up. PRD WI-13 (collector-muse-antigravity) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const museCollector: PlanUsageCollector = {
  id: 'muse',
  collect: async () => [notConfigured('muse', 'Muse')],
};
