/**
 * plan-usage/kimi.ts — the Kimi Code plan-usage collector (PAN-6055).
 *
 * Stub: reports Kimi Code as not set up. PRD WI-6 (collector-kimi) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const kimiCollector: PlanUsageCollector = {
  id: 'kimi',
  collect: async () => [notConfigured('kimi', 'Kimi Code')],
};
