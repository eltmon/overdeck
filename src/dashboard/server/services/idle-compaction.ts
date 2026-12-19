/**
 * Opt-in idle compaction (PAN-6057 WI-33, D-15).
 *
 * Claude subscriptions cache a prompt for 60 minutes. When an idle Claude Code
 * conversation with a large context (≥ 200 000 tokens) is about to lose its
 * cache, the next message would re-read the whole history at full price.
 * With `usage.idle_compaction: before_cache_expiry` this patrol sends
 * `/compact` to such a conversation once, while its last turn is 50–60
 * minutes old, and records an activity entry. Every other mode sends nothing
 * (NFR-1: the only automatic sends are the continue message and this opt-in).
 *
 * Runs every 60 s in the primary dashboard (main.ts). One send per
 * conversation per last turn, remembered in memory.
 */
import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { getAgentRuntimeStateSync } from '../../../lib/agents.js';
import { sendConversationText, COMPACT_COMMAND } from '../../../lib/overdeck/conversation-compact-send.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { readPlanUsageConfig, type PlanUsageIdleCompaction } from '../../../lib/plan-usage/config.js';
import { computeContextUsage } from './conversation/context-usage.js';
import { listLiveHoldConversations } from './usage-limit-hold-sources.js';

export const IDLE_COMPACTION_TICK_MS = 60_000;
export const IDLE_COMPACTION_MIN_TOKENS = 200_000;
const WINDOW_START_MS = 50 * 60_000;
const WINDOW_END_MS = 60 * 60_000;

export interface IdleCompactionDeps {
  readonly now: () => number;
  readonly mode: () => PlanUsageIdleCompaction;
  /** Live conversations (the usage-limit hold's liveness filter); filtered to Claude Code here. */
  readonly listConversations: () => Promise<LegacyConversation[]>;
  readonly isWorking: (conv: LegacyConversation) => boolean;
  readonly contextUsage: (conv: LegacyConversation) => Promise<{ estimatedTokens: number; lastTurnAt?: string | null } | null>;
  readonly sendCompact: (name: string) => Promise<{ ok: boolean; error?: string }>;
  readonly record: (conv: LegacyConversation, tokens: number) => void;
}

const defaultDeps: IdleCompactionDeps = {
  now: () => Date.now(),
  mode: () => readPlanUsageConfig().idleCompaction,
  listConversations: listLiveHoldConversations,
  isWorking: (conv) => getAgentRuntimeStateSync(conv.tmuxSession)?.state === 'active',
  contextUsage: async (conv) => {
    const file = await resolveSessionFile(conv);
    return file ? computeContextUsage(file, conv.model ?? null) : null;
  },
  sendCompact: (name) => sendConversationText(name, COMPACT_COMMAND),
  record: (conv, tokens) => emitActivityEntry({
    source: 'dashboard',
    level: 'info',
    audience: 'diagnostic',
    message: `Compacted "${conv.title || conv.name}" (${Math.round(tokens / 1000)}k tokens) before its prompt cache expired`,
    link: `/conv/${encodeURIComponent(conv.name)}`,
  }),
};

let deps: IdleCompactionDeps = defaultDeps;
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;
/** `<name>:<lastTurnAt>` already compacted. */
const compacted = new Set<string>();

/** One patrol pass. Exported for tests. */
export async function runIdleCompactionTick(): Promise<void> {
  if (ticking || deps.mode() !== 'before_cache_expiry') return;
  ticking = true;
  try {
    const nowMs = deps.now();
    const conversations = (await deps.listConversations()).filter((conv) => (conv.harness ?? 'claude-code') === 'claude-code');
    for (const conv of conversations) {
      if (deps.isWorking(conv)) continue;
      const usage = await deps.contextUsage(conv).catch(() => null);
      if (!usage?.lastTurnAt || usage.estimatedTokens < IDLE_COMPACTION_MIN_TOKENS) continue;
      const age = nowMs - Date.parse(usage.lastTurnAt);
      if (!(age >= WINDOW_START_MS && age < WINDOW_END_MS)) continue;
      const key = `${conv.name}:${usage.lastTurnAt}`;
      if (compacted.has(key)) continue;
      compacted.add(key);
      const sent = await deps.sendCompact(conv.name).catch(() => ({ ok: false }));
      if (sent.ok) deps.record(conv, usage.estimatedTokens);
    }
  } catch (error) {
    console.warn(`[idle-compaction] tick failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    ticking = false;
  }
}

/** Start the patrol (primary dashboard only; main.ts checks). The mode is read every tick, so a Settings change applies without a restart. */
export function startIdleCompaction(overrides: Partial<IdleCompactionDeps> = {}): void {
  if (timer) return;
  deps = { ...defaultDeps, ...overrides };
  timer = setInterval(() => void runIdleCompactionTick(), IDLE_COMPACTION_TICK_MS);
  timer.unref?.();
}

/** Test seam. */
export function _resetIdleCompactionForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  ticking = false;
  compacted.clear();
  deps = defaultDeps;
}
