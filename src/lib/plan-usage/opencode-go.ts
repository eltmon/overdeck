/**
 * plan-usage/opencode-go.ts — the OpenCode Go plan-usage collector (PAN-6055).
 *
 * Stub: reports OpenCode Go as not set up. PRD WI-9 (collector-opencode-go) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const opencodeGoCollector: PlanUsageCollector = {
  id: 'opencode-go',
  collect: async () => [notConfigured('opencode-go', 'OpenCode Go')],
};
