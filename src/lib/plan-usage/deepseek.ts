/**
 * plan-usage/deepseek.ts — the DeepSeek plan-usage collector (PAN-6055).
 *
 * Stub: reports DeepSeek as not set up. PRD WI-12 (collector-minimax-deepseek) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const deepseekCollector: PlanUsageCollector = {
  id: 'deepseek',
  collect: async () => [notConfigured('deepseek', 'DeepSeek')],
};
