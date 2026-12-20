/**
 * PAN-6522: the marker scan for customer feedback proposals (PRD D-13, D-14).
 *
 * Role: look through a tracker's recent issues for a proposal's marker line
 * after an uncertain create attempt. The tracker itself is resolved, and the
 * issue created, by `project-tracker.ts`.
 */

import { Effect } from 'effect';
import { markerLine } from '../../../lib/cloister/factory-signals-model.js';
import type { Issue, IssueTracker } from '../../../lib/tracker/interface.js';
import { TRACKER_TIMEOUT } from './project-tracker.js';

const MARKER_SCAN_LIMIT = 50;

/** Whether `description`'s last non-empty line is exactly the proposal's marker line (D-14). */
function endsWithMarker(description: string | undefined, marker: string): boolean {
  const lines = (description ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? '').trim();
    if (line.length > 0) return line === marker;
  }
  return false;
}

type MarkerScan = { ok: true; issue: Issue | null } | { ok: false };

/**
 * Look for a proposal's marker line among the first 50 issues the tracker
 * lists, closed ones included (D-13 step 7). The marker must be the body's last
 * non-empty line, where `buildProposalIssueBody` writes it, so an issue that
 * quotes a marker in its text never matches. GitHub lists the newest first;
 * other trackers use their default order, so the scan is best effort.
 */
export async function findIssueByMarker(tracker: IssueTracker, proposalId: string): Promise<MarkerScan> {
  const marker = markerLine(proposalId);
  return Effect.runPromise(
    Effect.suspend(() => tracker.listIssues({ includeClosed: true, limit: MARKER_SCAN_LIMIT })).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((issues): MarkerScan => ({
        ok: true,
        issue: issues.slice(0, MARKER_SCAN_LIMIT).find((candidate) => endsWithMarker(candidate.description, marker)) ?? null,
      })),
      Effect.catch(() => Effect.succeed<MarkerScan>({ ok: false })),
    ),
  ).catch((): MarkerScan => ({ ok: false }));
}
