/**
 * plan-usage/zai.ts — the z.ai plan-usage collector (PAN-6055).
 *
 * Stub: reports z.ai as not set up. PRD WI-8 (collector-zai) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const zaiCollector: PlanUsageCollector = {
  id: 'zai',
  collect: async () => [notConfigured('zai', 'z.ai')],
};
