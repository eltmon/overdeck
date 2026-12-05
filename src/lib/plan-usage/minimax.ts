/**
 * plan-usage/minimax.ts — the MiniMax plan-usage collector (PAN-6055).
 *
 * Stub: reports MiniMax as not set up. PRD WI-12 (collector-minimax-deepseek) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const minimaxCollector: PlanUsageCollector = {
  id: 'minimax',
  collect: async () => [notConfigured('minimax', 'MiniMax')],
};
