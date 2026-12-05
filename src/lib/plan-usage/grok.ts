/**
 * plan-usage/grok.ts — the Grok plan-usage collector (PAN-6055).
 *
 * Stub: reports Grok as not set up. PRD WI-7 (collector-grok) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const grokCollector: PlanUsageCollector = {
  id: 'grok',
  collect: async () => [notConfigured('grok', 'Grok')],
};
