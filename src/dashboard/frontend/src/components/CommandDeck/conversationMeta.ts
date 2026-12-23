/**
 * conversationMeta — the four fixed slots of a flat conversation row's meta
 * line (PAN-6564): ACTIVITY (the status word, else how long ago), DIFF
 * (`+added −removed`), COST, then the chips in the row's TAIL. An empty slot
 * keeps its width, so the columns line up across rows. Branch and tokens go
 * into the line's tooltip. The harness and model are on the row's provider
 * tag (ConversationProviderTag), not here.
 */

import { getRuntimeBehavior, normalizeHarnessName, type ConversationChangeTotals, type DisplayCurrency } from '@overdeck/contracts';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { formatCost, moneyTitle } from '../../lib/displayCurrency';
import type { ConversationStatus } from './conversationStatus';

/** Compact token count, e.g. 1234 → "1.2k", 2_500_000 → "2.5M". */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${tokens}`;
}

/** A harness id's declared display name; an unknown future id stays raw. */
export function shortHarness(harness: string): string {
  const runtime = normalizeHarnessName(harness);
  return runtime ? getRuntimeBehavior(runtime).displayName : harness;
}

/**
 * The harness's display label, or null for the default (Claude Code) — the
 * one harness-name comparison UI call sites share (PAN-4562), so a second
 * caller (e.g. the New conversation button's summary line, PAN-5335) reuses
 * this instead of adding its own branch.
 */
export function nonDefaultHarnessLabel(harness: string): string | null {
  return harness !== 'claude-code' ? shortHarness(harness) : null;
}

export interface ConversationMetaSlot {
  text: string;
  /** A tooltip for this slot alone. */
  title: string;
}

export interface ConversationMetaSlots {
  activity: ConversationMetaSlot;
  /** Null when the conversation changed no files: the slot stays, empty. */
  diff: ConversationMetaSlot | null;
  /** Null when no cost is recorded. */
  cost: ConversationMetaSlot | null;
  /** "Branch x · N tokens", for the whole line. */
  title: string;
}

/**
 * The conversation fields the meta line reads. Structural, so this module
 * does not import ConversationList (ConversationRow imports this module).
 */
export interface MetaConversation {
  lastActivityAt?: string | null;
  lastAttachedAt: string | null;
  createdAt: string;
  changeTotals?: ConversationChangeTotals;
  totalCost?: number;
  totalTokens?: number;
  branch?: string | null;
}

/**
 * The ACTIVITY slot's short time: "44m", "3h", "yesterday", "Mar 14". A date
 * in another year shortens to "Mar 2025" so it fits the slot (design brief
 * decision 13); the slot's tooltip keeps the full date.
 */
export function shortActivityTime(relative: string): string {
  return relative.replace(/ ago$/, '').replace(/ \d{1,2}, (\d{4})$/, ' $1');
}

export function conversationMetaSlots(
  conv: MetaConversation,
  status: ConversationStatus,
  now: Date,
  display?: DisplayCurrency,
): ConversationMetaSlots {
  const relative = formatRelativeTime(conv.lastActivityAt ?? conv.lastAttachedAt ?? conv.createdAt, now);
  const activity: ConversationMetaSlot = {
    text: status.activityWord ?? shortActivityTime(relative),
    title: status.kind === 'idle' ? `Idle — last activity ${relative}`
      // The time is the last transcript activity, not the stop time (CodeRabbit 4916532512).
      : status.kind === 'ended' ? `Ended — last activity ${relative}`
      : status.detail ?? status.label,
  };

  const changes = conv.changeTotals;
  const diff: ConversationMetaSlot | null = changes && changes.files > 0
    ? {
        text: `+${changes.additions} −${changes.deletions}`,
        title: [
          `${changes.files} ${changes.files === 1 ? 'file' : 'files'} changed`,
          changes.uncommittedFiles > 0 ? `${changes.uncommittedFiles} not committed` : null,
        ].filter(Boolean).join(' · '),
      }
    : null;

  const cost: ConversationMetaSlot | null = conv.totalCost !== undefined && conv.totalCost > 0
    ? {
        text: formatCost(conv.totalCost, { mode: 'compact' }, display),
        // The full value, since the compact text can ellipsize in its track.
        title: `Total cost ${moneyTitle(conv.totalCost, display)} (cache-discount aware)`,
      }
    : null;

  const title = [
    conv.branch ? `Branch ${conv.branch}` : null,
    conv.totalTokens !== undefined && conv.totalTokens > 0 ? `${formatTokens(conv.totalTokens)} tokens` : null,
  ].filter(Boolean).join(' · ');

  return { activity, diff, cost, title };
}
