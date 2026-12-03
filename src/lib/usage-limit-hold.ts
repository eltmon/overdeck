/**
 * Usage-limit hold rules (PAN-5856 WI-1): the pure decisions behind the
 * dashboard's usage-limit hold service. No I/O.
 *
 * When the Claude Code account hits its usage limit every session stops at a
 * menu ("Stop and wait for limit to reset" / "Wait here, then continue
 * automatically at …" / "Switch to usage credits"). The hold service
 * (src/dashboard/server/services/usage-limit-hold.ts) finds those sessions,
 * and these rules decide which limit stopped them, when it resets, who may
 * resume them, when an automatic resume is due, and which option to select.
 * The only option Overdeck ever selects is the stop-and-wait option; the
 * credits option spends money and is never chosen.
 */
import type { UsageLimitHoldResumeMode, UsageLimitWindow } from '@overdeck/contracts';
import { parseLimitResetText } from './overdeck/limit-reset-text.js';
import { FLYWHEEL_CONVERSATION_SESSION } from './flywheel/constants.js';

/** The continue message sent after the menu is answered. */
export const USAGE_LIMIT_RESUME_MESSAGE = 'The usage limit has reset; continue where you stopped.';

/** An automatic resume waits this long past the reset instant. */
export const AUTO_RESUME_GRACE_MS = 60_000;

const STOP_AND_WAIT_LABEL = /\blimit to reset\b/i;
const CREDITS_LABEL = /\bcredits?\b/i;

/** seven_day* → weekly, five_hour → session; else the headline ("weekly", "session", "5-hour"); else other. */
export function usageLimitWindowOf(rateLimitType: string | null, headline: string): UsageLimitWindow {
  if (rateLimitType?.startsWith('seven_day')) return 'weekly';
  if (rateLimitType === 'five_hour') return 'session';
  if (/\bweekly\b/i.test(headline)) return 'weekly';
  if (/\bsession\b|\b5-hour\b/i.test(headline)) return 'session';
  return 'other';
}

/** Index of the "…limit to reset" option; null when none, or when that label also mentions credits. */
export function stopAndWaitOptionIndex(options: ReadonlyArray<{ label: string }>): number | null {
  const index = options.findIndex((option) => STOP_AND_WAIT_LABEL.test(option.label));
  if (index < 0) return null;
  return CREDITS_LABEL.test(options[index]!.label) ? null : index;
}

/**
 * D2: the transcript's reset instant first, else the pane text parsed against
 * the time the entry was first seen, else null. The anchor is never the
 * current time, so a reset that has already passed is not rolled forward.
 */
export function resolveHoldResetAt(input: {
  transcript: { resetsAt: string | null; source: 'quota-limits' | 'message-text' | null } | null;
  paneResetsText: string | null;
  firstSeenAtMs: number;
}): { resetsAt: string | null; source: 'quota-limits' | 'message-text' | 'pane-text' | null } {
  if (input.transcript?.resetsAt) {
    return { resetsAt: input.transcript.resetsAt, source: input.transcript.source };
  }
  if (input.paneResetsText !== null) {
    const resetsAt = parseLimitResetText(`resets ${input.paneResetsText}`, new Date(input.firstSeenAtMs));
    if (resetsAt) return { resetsAt, source: 'pane-text' };
  }
  return { resetsAt: null, source: null };
}

/** D3: agents, the Flywheel and lanes resume automatically; every other conversation waits for the operator. */
export function holdResumeMode(
  subject:
    | { kind: 'agent' }
    | { kind: 'conversation'; tmuxSession: string; laneKey: string | null },
): UsageLimitHoldResumeMode {
  if (subject.kind === 'agent') return 'auto';
  if (subject.tmuxSession === FLYWHEEL_CONVERSATION_SESSION) return 'auto';
  if (subject.laneKey !== null) return 'auto';
  return 'operator';
}

/** D4 time rule only (the frozen/env/pause checks live in the service). */
export function isDueForAutoResume(
  entry: { resumeMode: UsageLimitHoldResumeMode; resetsAt: string | null },
  nowMs: number,
  lastAutoAttemptResetsAt: string | null | undefined,
): boolean {
  if (entry.resumeMode !== 'auto' || entry.resetsAt === null) return false;
  const resetMs = Date.parse(entry.resetsAt);
  if (Number.isNaN(resetMs)) return false;
  if (nowMs < resetMs + AUTO_RESUME_GRACE_MS) return false;
  return lastAutoAttemptResetsAt !== entry.resetsAt;
}
