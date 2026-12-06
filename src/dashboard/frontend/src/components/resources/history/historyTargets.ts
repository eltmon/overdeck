/**
 * PAN-5847: map a history annotation to the Resources page row it names, to
 * the issue or conversation it links to, and highlight that row.
 *
 * Sections that hide rows (behind "Show all N" or a collapsed group) listen
 * for `REVEAL_ROW_EVENT` on `window` and show the row before `highlightRow`
 * queries it.
 */
import type { HeldResources, HostProcessResource, ResourceHistoryAnnotation } from '../../../types';
import { navigateToIssue } from '../../AgentPillPopoverRow';
import { openConversationRoute } from '../../chat/ConversationMachineBanner';

export const REVEAL_ROW_EVENT = 'resources:reveal-row';

export interface RevealRowDetail {
  rowId: string;
}

export type AnnotationLink =
  | { kind: 'issue'; issueId: string }
  | { kind: 'conversation'; name: string };

/** The `data-row-id` of the row an annotation names, first match wins; null when none is on the page. */
export function resolveAnnotationRow(
  annotation: ResourceHistoryAnnotation,
  held: HeldResources | undefined,
  hostProcesses: readonly HostProcessResource[],
): string | null {
  const target = annotation.target;
  if (!target) return null;

  if (held && target.agentId) {
    const agentId = target.agentId;
    const issue = held.issues.find((row) => row.liveAgents.some((agent) => agent.agentId === agentId));
    if (issue) return `issue:${issue.issueId}`;
    const conversation = held.conversations.find((agent) => agent.agentId === agentId);
    if (conversation) return `conversation:${conversation.paneId}`;
    const finished = held.finished.find((agent) => agent.agentId === agentId);
    if (finished) return `finished:${finished.paneId}`;
  }

  if (held && target.conversationName) {
    const name = target.conversationName;
    const conversation = held.conversations.find((agent) => agent.conversation?.name === name);
    if (conversation) return `conversation:${conversation.paneId}`;
  }

  if (held && target.issueId) {
    const issueId = target.issueId;
    if (held.issues.some((row) => row.issueId === issueId)) return `issue:${issueId}`;
  }

  if (target.pids.length > 0) {
    const pids = new Set(target.pids);
    const process = hostProcesses.find((row) => row.pids?.some((pid) => pids.has(pid)));
    if (process) return `process:${process.id}`;
  }

  return null;
}

/** The issue link when the target has an issue, else the conversation link, else null. */
export function annotationLink(annotation: ResourceHistoryAnnotation): AnnotationLink | null {
  const target = annotation.target;
  if (target?.issueId) return { kind: 'issue', issueId: target.issueId };
  if (target?.conversationName) return { kind: 'conversation', name: target.conversationName };
  return null;
}

export function openAnnotationLink(link: AnnotationLink): void {
  if (link.kind === 'issue') navigateToIssue(link.issueId);
  else openConversationRoute(link.name);
}

/**
 * Ask sections to reveal the row, then scroll it into view and flash it.
 * Returns false when no row with that id is on the page.
 */
export function highlightRow(rowId: string): boolean {
  window.dispatchEvent(new CustomEvent<RevealRowDetail>(REVEAL_ROW_EVENT, { detail: { rowId } }));
  // Compare ids instead of building a selector, so no row id needs CSS escaping.
  const row = Array.from(document.querySelectorAll<HTMLElement>('[data-row-id]'))
    .find((element) => element.dataset['rowId'] === rowId);
  if (!row) return false;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  row.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  // Remove, force a reflow, add: the flash replays on a second click.
  row.classList.remove('anim-row-flash');
  void row.offsetWidth;
  row.classList.add('anim-row-flash');
  return true;
}
