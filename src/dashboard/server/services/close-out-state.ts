/**
 * PAN-7452: what happens next to a merged issue, for the rows and the issue page.
 *
 * The deacon reports the outlook of each issue that waits (`close-out-outlook.ts`).
 * Here it meets what only the reader knows: whether the automatic close-out is on,
 * the delay as it is now, and whether an agent works on the issue. Nothing is read
 * from GitHub, and without an outlook nothing is said.
 */
import type { DerivedCloseOut, DerivedIssueState } from '@overdeck/contracts';
import { closeOutOutlook, type CloseOutOutlook } from '../../../lib/cloister/close-out-outlook.js';
import { closeOutDelayMinutes, readCloseOutSettings } from '../../../lib/cloister/close-out-settings.js';
import { resolveGitHubIssue } from '../../../lib/tracker-utils.js';

type TrackerRow = { open: boolean; labels: readonly string[] } | null | undefined;

export interface CloseOutFacts {
  /** The tracker's row; null when no tracker has answered. */
  issue: TrackerRow;
  isGitHub: boolean;
  auto: unknown;
  /** `close_out.auto_delay_minutes` as cloister.toml holds it. */
  delayMinutes: unknown;
  outlook: CloseOutOutlook | null;
}

export function closeOutOf(state: DerivedIssueState, { issue, isGitHub, auto, delayMinutes, outlook }: CloseOutFacts): DerivedCloseOut | undefined {
  if (state.state !== 'merged' || !issue?.open || state.ticket?.closedOut) return undefined;
  if (!isGitHub) return { status: 'manual', details: 'Automatic close-out works only for GitHub issues.' };
  const delay = closeOutDelayMinutes(delayMinutes);
  if (auto !== true || delay === null) return { status: 'manual', details: 'Automatic close-out is off in Settings.' };
  // The patrol looks at an issue by this label; an outlook without it is an old one.
  if (!outlook || !issue.labels.some((label) => label.toLowerCase() === 'verifying-on-main')) return undefined;
  switch (outlook.status) {
    case 'not-live':
      return { status: 'not-live', details: outlook.details };
    case 'scheduled':
      return { status: 'scheduled', closesAt: new Date(Date.parse(outlook.since) + delay * 60_000).toISOString() };
    case 'held':
      return {
        status: 'held',
        reason: outlook.reason,
        details: outlook.details,
        ...(outlook.needsYou && !state.agentLive ? { needsYou: true as const } : {}),
      };
  }
}

/** The states with `closeOut` on the merged ones. Never throws: without it, a row says only "Merged". */
export async function addCloseOut(
  states: Map<string, DerivedIssueState>,
  issues: Readonly<Record<string, TrackerRow>>,
): Promise<Map<string, DerivedIssueState>> {
  const merged = [...states].filter(([, state]) => state.state === 'merged');
  if (merged.length === 0) return states;
  try {
    const settings = await readCloseOutSettings();
    const added = new Map(states);
    for (const [issueId, state] of merged) {
      const closeOut = closeOutOf(state, {
        issue: issues[issueId],
        isGitHub: resolveGitHubIssue(issueId).isGitHub,
        auto: settings.auto.value,
        delayMinutes: settings.auto_delay_minutes.value,
        outlook: closeOutOutlook(issueId),
      });
      if (closeOut) added.set(issueId, { ...state, closeOut });
    }
    return added;
  } catch (error) {
    console.warn('[close-out-state] when the merged issues close is not known:', error);
    return states;
  }
}
