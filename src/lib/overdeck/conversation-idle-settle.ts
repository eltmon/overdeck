/**
 * PAN-4655: settle operator conversations nobody has touched for
 * `conversations.auto_settle_idle_days` days (settle reason 'idle').
 *
 * One pass groups the operator list by display root (the Command Deck D27
 * rule), drops groups on cheap facts first (settled, snoozed, reset, released,
 * fork in progress, recent create/attach), then reads liveness, the
 * pending-input feed, and each member's transcript tail. Only roots are
 * written, through the guarded settleIdleConversation() door, so an operator
 * unsettle that lands mid-sweep wins. The dashboard host is
 * src/dashboard/server/services/conversation-idle-settle-service.ts.
 */
import { stat } from 'node:fs/promises';
import { scanPendingInputs } from '../agent-enrichment.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { getConversationsAutoSettleIdleDays } from './control-settings.js';
import { isAgentConversationName, listConversations, type LegacyConversation } from './conversations.js';
import { groupByDisplayRoot } from './conversation-groups.js';
import { listIdleClocks, settleIdleConversation, wakeSettledConversation, type IdleClock } from './conversation-triage-store.js';

export const DAY_MS = 86_400_000;

const TRANSCRIPT_READ_CONCURRENCY = 8;

/**
 * D2: the modified time when it is at or before the cutoff (no record can be
 * newer than the file); else the last user/assistant record time in the tail,
 * because Claude Code touches a running transcript without writing a record
 * (PAN-4515); else the modified time. Null when the file cannot be read.
 */
export async function readTranscriptLastActivityMs(path: string, cutoffMs: number): Promise<number | null> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
  if (mtimeMs <= cutoffMs) return mtimeMs;
  const { lastRecordAt } = await scanPendingInputs(path);
  const recordMs = lastRecordAt ? Date.parse(lastRecordAt) : NaN;
  return Number.isFinite(recordMs) ? recordMs : mtimeMs;
}

export interface IdleSettleDeps {
  now?: () => number;
  idleDays?: () => number;
  listRows?: () => LegacyConversation[];
  listIdleClocks?: () => Map<string, IdleClock>;
  /** Live terminal session names; null when the backend did not answer. */
  listLiveSessions: () => Promise<ReadonlySet<string> | null>;
  /** Names waiting on the operator (pending-input feed); null when the feed failed. */
  listWaitingNames: (live: ReadonlySet<string>) => Promise<ReadonlySet<string> | null>;
  resolveTranscript: (conv: LegacyConversation) => Promise<string | null>;
  lastActivityMs?: (path: string, cutoffMs: number) => Promise<number | null>;
  settle?: (name: string, cutoffMs: number, nowMs: number) => boolean;
  log?: (line: string) => void;
}

function isAtOrBefore(iso: string | null, cutoffMs: number): boolean {
  if (iso === null) return true;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= cutoffMs;
}

function isCandidateGroup(members: readonly LegacyConversation[], clock: IdleClock | undefined, cutoffMs: number): boolean {
  const root = members[0]!;
  if (isAgentConversationName(root.name) || root.releasedTo) return false;
  if (!clock || clock.settledAtMs !== null) return false;
  if (clock.snoozedUntilMs !== null && clock.snoozedUntilMs > cutoffMs) return false;
  if (clock.idleResetAtMs !== null && clock.idleResetAtMs > cutoffMs) return false;
  return members.every(
    (member) =>
      isAtOrBefore(member.createdAt, cutoffMs) &&
      isAtOrBefore(member.lastAttachedAt, cutoffMs) &&
      !(member.forkStatus && member.forkStatus !== 'failed'),
  );
}

/** One pass. Returns the names it settled. */
export async function sweepIdleConversations(deps: IdleSettleDeps): Promise<string[]> {
  const days = (deps.idleDays ?? getConversationsAutoSettleIdleDays)();
  if (days <= 0) return [];

  const log = deps.log ?? ((line: string) => console.log(line));
  const nowMs = (deps.now ?? Date.now)();
  const cutoffMs = nowMs - days * DAY_MS;

  const rows = (deps.listRows ?? (() => listConversations()))();
  const clocks = (deps.listIdleClocks ?? listIdleClocks)();
  const candidates = [...groupByDisplayRoot(rows).values()].filter((members) =>
    isCandidateGroup(members, clocks.get(members[0]!.name), cutoffMs),
  );
  if (candidates.length === 0) return [];

  const live = await deps.listLiveSessions();
  if (live === null) {
    log('[idle-settle] terminal sessions could not be listed; skipping this sweep');
    return [];
  }
  const waiting = await deps.listWaitingNames(live);
  if (waiting === null) {
    log('[idle-settle] pending-input feed failed; skipping this sweep');
    return [];
  }

  const lastActivityMs = deps.lastActivityMs ?? readTranscriptLastActivityMs;
  const settle = deps.settle ?? settleIdleConversation;
  const settled: string[] = [];
  const idleGroups = candidates.filter((members) => !members.some((member) => waiting.has(member.name)));

  await withConcurrencyLimit(
    idleGroups.map((members) => async () => {
      for (const member of members) {
        const path = await deps.resolveTranscript(member);
        if (path === null) {
          if (live.has(member.tmuxSession)) return;
          continue;
        }
        const activity = await lastActivityMs(path, cutoffMs);
        if (activity !== null && activity > cutoffMs) return;
      }
      const root = members[0]!;
      if (settle(root.name, cutoffMs, nowMs)) settled.push(root.name);
    }),
    TRANSCRIPT_READ_CONCURRENCY,
  );
  return settled;
}

export interface IdleResurfaceDeps {
  now?: () => number;
  listRows?: () => LegacyConversation[];
  listIdleClocks?: () => Map<string, IdleClock>;
  /** Live terminal session names; null when the backend did not answer. */
  listLiveSessions: () => Promise<ReadonlySet<string> | null>;
  resolveTranscript: (conv: LegacyConversation) => Promise<string | null>;
  lastActivityMs?: (path: string, sinceMs: number) => Promise<number | null>;
  resurface?: (name: string, settledAtMs: number, nowMs: number) => boolean;
  log?: (line: string) => void;
}

/** PAN-5611 FR-2: one pass. Ends 'idle' settles whose group has transcript activity after settled_at. Returns the names it resurfaced. */
export async function resurfaceActiveIdleSettles(deps: IdleResurfaceDeps): Promise<string[]> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const nowMs = (deps.now ?? Date.now)();

  const rows = (deps.listRows ?? (() => listConversations()))();
  const clocks = (deps.listIdleClocks ?? listIdleClocks)();
  const candidates = [...groupByDisplayRoot(rows).values()].filter((members) => {
    const clock = clocks.get(members[0]!.name);
    return clock !== undefined && clock.settledAtMs !== null && clock.settleReason === 'idle';
  });
  if (candidates.length === 0) return [];

  const live = await deps.listLiveSessions();
  if (live === null) {
    log('[idle-settle] terminal sessions could not be listed; skipping resurface');
    return [];
  }
  const liveGroups = candidates.filter((members) => members.some((member) => live.has(member.tmuxSession)));

  const lastActivityMs = deps.lastActivityMs ?? readTranscriptLastActivityMs;
  const resurface = deps.resurface ?? ((name: string, settledAtMs: number, atMs: number) => wakeSettledConversation(name, atMs, settledAtMs));
  const resurfaced: string[] = [];

  await withConcurrencyLimit(
    liveGroups.map((members) => async () => {
      const root = members[0]!;
      const settledAtMs = clocks.get(root.name)!.settledAtMs!;
      for (const member of members) {
        const path = await deps.resolveTranscript(member);
        if (path === null) continue;
        const activity = await lastActivityMs(path, settledAtMs);
        if (activity !== null && activity > settledAtMs) {
          if (resurface(root.name, settledAtMs, nowMs)) resurfaced.push(root.name);
          return;
        }
      }
    }),
    TRANSCRIPT_READ_CONCURRENCY,
  );
  return resurfaced;
}
