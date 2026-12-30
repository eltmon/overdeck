/**
 * PAN-6511 (WI-4, D-4) — the Board's decision card. It reuses the same
 * per-kind answer body the Loop's Queue column reuses
 * (`components/needsYou/DecisionAnswer.tsx`), rendered standalone for the
 * Needs-you strip. It holds no popup state of its own: the strip owns the
 * board hold that keeps the app-wide modals closed while this card answers
 * the same subject inline (D-3, `useLoopPopupHold().board`).
 *
 * See docs/DASHBOARD-ARCHITECTURE.md "Board decisions (PAN-6511)".
 */
import type { KeyboardEvent } from 'react';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { Decision } from '../../lib/useDecisions';
import { IssueOpener } from '../issue-link/IssueOpener';
import { DecisionAnswer, queueItemKind, type LoopQueueItemKind } from '../needsYou/DecisionAnswer';

const WORD: Record<Exclude<LoopQueueItemKind, 'open'>, string> = {
  question: 'Question',
  plan: 'Plan approval',
  permission: 'Permission',
};

/** The item's title without the `<ID> — ` prefix the selector adds; the kind line already shows the id. */
function titleWithoutIssuePrefix(item: NeedsYouItem): string {
  const prefix = item.issueId ? `${item.issueId} — ` : null;
  return prefix && item.title.startsWith(prefix) ? item.title.slice(prefix.length) : item.title;
}

export interface BoardDecisionProps {
  item: NeedsYouItem;
  decisions: readonly Decision[];
  onOpenIssue(issueId: string): void;
}

/** A standalone card rendering a Needs-you item's answer body on the Board; null for an item with nothing to answer here. */
export function BoardDecision({ item, decisions, onOpenIssue }: BoardDecisionProps) {
  const kind = queueItemKind(item);
  if (kind === 'open') return null;
  const issueId = item.issueId;

  // An option button, the issue-id button or the answer textbox inside this
  // card must not also reach a document-level keydown listener (e.g. the
  // Board's own j/k/Enter navigation) meant for something else.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target !== event.currentTarget) {
      event.stopPropagation();
    }
  };

  return (
    <div
      data-testid="board-decision"
      data-kind={kind}
      data-needs-you-key={item.key}
      onKeyDown={onKeyDown}
      className="w-[340px] rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-floating"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <span className="font-medium text-state-needs-you">{WORD[kind]}</span>
        {issueId ? (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={() => onOpenIssue(issueId)}
              className="font-mono-ui text-[11px] text-body-foreground hover:underline hover:underline-offset-[3px]"
            >
              {issueId}
            </button>
          </>
        ) : null}
      </div>
      <div className="mt-px break-words text-[13px] font-medium leading-snug text-foreground">
        {issueId ? <IssueOpener issueId={issueId} className="max-w-full">{titleWithoutIssuePrefix(item)}</IssueOpener> : titleWithoutIssuePrefix(item)}
      </div>
      <div className="max-h-60 overflow-y-auto">
        <DecisionAnswer item={item} decisions={decisions} keyHints={false} />
      </div>
    </div>
  );
}
