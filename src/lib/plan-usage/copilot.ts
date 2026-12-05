/**
 * plan-usage/copilot.ts — the Copilot plan-usage collector (PAN-6055).
 *
 * Stub: reports Copilot as not set up. PRD WI-10 (collector-copilot) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const copilotCollector: PlanUsageCollector = {
  id: 'copilot',
  collect: async () => [notConfigured('copilot', 'Copilot')],
};
