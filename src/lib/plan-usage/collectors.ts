/**
 * plan-usage/collectors.ts — every S2 collector, in the FR-7 order (PAN-6055).
 *
 * Claude and Codex are not here: the plan-usage service reads them through
 * its own S1 units (OAuth poll, live drops, rollouts, CLIProxy pool).
 */

import type { PlanUsageCollector } from './collector.js';
import { antigravityCollector } from './antigravity.js';
import { copilotCollector } from './copilot.js';
import { cursorCollector } from './cursor.js';
import { deepseekCollector } from './deepseek.js';
import { grokCollector } from './grok.js';
import { kimiCollector } from './kimi.js';
import { minimaxCollector } from './minimax.js';
import { museCollector } from './muse.js';
import { opencodeGoCollector } from './opencode-go.js';
import { zaiCollector } from './zai.js';

export const PLAN_USAGE_COLLECTORS: readonly PlanUsageCollector[] = [
  kimiCollector,
  grokCollector,
  zaiCollector,
  opencodeGoCollector,
  cursorCollector,
  copilotCollector,
  minimaxCollector,
  deepseekCollector,
  antigravityCollector,
  museCollector,
];
