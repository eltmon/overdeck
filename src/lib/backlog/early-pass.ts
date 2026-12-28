/**
 * PAN-7460: why an automatic sequencer pass should run before the 4-hour pause
 * since the last pass ends. Two reasons: an urgent issue the sequence has not
 * ranked, and nothing left that can start.
 *
 * Neither can loop. A pass ranks the unranked issue it ran for, and "the list
 * ran out" is one pass per time the list empties. The check reads the start
 * selection `pan backlog next` reads and the issue read model; it makes no
 * request of its own.
 */
import { detectIsEpic, openProjectIssues } from './backlog-input.js';
import { loadStartSelectionInput } from './pickup-input.js';
import { BLOCKS_MAIN_LABEL, isAutoPickable, pickupState, selectStartable } from './pickup.js';
import type { SequenceNode } from './types.js';

export type EarlyPassReason = 'urgent-issue' | 'nothing-to-start';

/** With priority 1 or 2, what makes an issue urgent. `P2` is "Priority: High" here. */
const URGENT_LABELS = new Set([BLOCKS_MAIN_LABEL, 'critical', 'urgent', 'p0', 'p1', 'p2']);

/** Projects where an earlier check in this process saw something left to start. */
const _sawCandidate = new Set<string>();

export async function earlyPassReason(projectKey: string, projectRoot: string): Promise<EarlyPassReason | null> {
  const { getSharedIssueService } = await import('../../dashboard/server/services/issue-service-singleton.js');
  const issueService = getSharedIssueService();
  // What is not read yet looks like nothing left to start, and no pass may run now (PAN-7682).
  if (issueService.ticketReads.isBeingRead(projectKey)) return null;
  const { input, sequence } = await loadStartSelectionInput(projectRoot);
  if (sequence !== 'ok') return null;
  const selection = selectStartable(input);
  // A book item its lane holds back is in neither `start` nor `waiting`.
  const somethingLeft = selection.start.length + selection.waiting.length + (input.book?.items.length ?? 0) > 0;
  if (somethingLeft) _sawCandidate.add(projectKey);

  const ranked = new Set(input.doc.nodes.map((node) => node.issue.toUpperCase()));
  const unranked = openProjectIssues(issueService.getIssues() as Array<Record<string, unknown>>, projectKey)
    .filter((issue) => !ranked.has(issue.ref.toUpperCase()))
    .map((issue) => {
      const node = { issue: issue.ref, gate: 'auto', isEpic: detectIsEpic(issue.title, issue.labels) } as SequenceNode;
      return { issue, state: pickupState(node, input.lk) };
    });

  const urgent = unranked.some(({ issue, state }) =>
    (issue.priority === 1 || issue.priority === 2 || issue.labels.some((label) => URGENT_LABELS.has(label.toLowerCase())))
    && !input.lk.isInPipeline(issue.ref) && !state.parked && !state.vetoed);
  if (urgent) return 'urgent-issue';

  const canBeFilled = selection.start.length === 0
    && !selection.waiting.some((entry) => entry.reason.kind === 'no-slot')
    && unranked.some(({ state }) => isAutoPickable(state, input.autoPickupBacklog));
  const ranOut = !somethingLeft && _sawCandidate.has(projectKey);
  return canBeFilled || ranOut ? 'nothing-to-start' : null;
}

/** A pass started: the list has to fill and run out again before it is a reason once more. */
export function noteAutomaticPassStarted(projectKey: string): void {
  _sawCandidate.delete(projectKey);
}

/** Test seam: no production caller. */
export function resetEarlyPassForTests(): void {
  _sawCandidate.clear();
}
