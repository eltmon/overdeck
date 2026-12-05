/**
 * plan-usage/cursor.ts — the Cursor plan-usage collector (PAN-6055).
 *
 * Stub: reports Cursor as not set up. PRD WI-11 (collector-cursor) replaces it with the real reader.
 */

import { notConfigured, type PlanUsageCollector } from './collector.js';

export const cursorCollector: PlanUsageCollector = {
  id: 'cursor',
  collect: async () => [notConfigured('cursor', 'Cursor')],
};
