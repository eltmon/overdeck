/**
 * PAN-6522 D-21: one customer feedback proposal.
 *
 * Collapsed, the card shows its derived title and a "N items · sources ·
 * updated" line behind an expand button with `aria-expanded`. Expanded, it
 * lists each item's excerpt and provenance, then the actions its state allows:
 * an open proposal can be split, dismissed or turned into one tracker issue;
 * an uncertain conversion offers **Create anyway** (`confirmRetry: true`);
 * a converted one links to its issue.
 *
 * Every excerpt, title, external ID and source reference renders as React
 * text (NFR-4); a source URL is a link only when it starts with `http://` or
 * `https://`. Status words use muted text: nothing here is green.
 */
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { workLink } from '../../lib/work/workRoute';
import {
  feedbackQueryKey,
  localDate,
  postFeedbackApprove,
  postFeedbackDismiss,
  postFeedbackSplit,
  trackerName,
  type FeedbackItem,
  type FeedbackProposal,
  type FeedbackTrackerType,
  type PostResult,
} from './feedbackApi';

const MAX_TITLE_CHARS = 200;
const MAX_REASON_CHARS = 500;

function isHttpUrl(value: string | null): value is string {
  return !!value && (value.startsWith('http://') || value.startsWith('https://'));
}

function sourceIds(items: readonly FeedbackItem[]): string {
  return [...new Set(items.map((item) => item.sourceId))].join(', ');
}

function openIssueInWork(projectKey: string, issueId: string): void {
  window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project: projectKey, issue: issueId }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function resultMessage(result: PostResult<unknown>): string | null {
  if (result.kind === 'ok') return null;
  if (result.kind === 'refused') return `Refused: ${result.reason}`;
  if (result.reason === 'tracker-refused') return `The tracker refused the issue: ${result.detail ?? 'no detail'}`;
  if (result.reason === 'tracker-uncertain') return null;
  if (result.reason === 'denied') return 'You do not have permission to change customer feedback.';
  return `Refused: ${result.reason}`;
}

function ItemRow({
  item,
  selectable,
  checked,
  onToggle,
}: {
  item: FeedbackItem;
  selectable: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const received = item.receivedAt ? localDate(item.receivedAt) : 'unknown';
  return (
    <li data-testid="feedback-item" className="flex gap-[8px] border-t border-border py-[6px] text-[12px]">
      {selectable ? (
        <input
          type="checkbox"
          aria-label={`Select ${item.externalId}`}
          checked={checked}
          onChange={onToggle}
          className="mt-[2px]"
        />
      ) : null}
      <div className="min-w-0 flex-1">
        {item.excerpt === null ? (
          <p className="text-muted-foreground">Removed with its source on {localDate(item.purgedAt)}.</p>
        ) : (
          <p data-testid="feedback-excerpt" className="whitespace-pre-wrap break-words text-body-foreground">{item.excerpt}</p>
        )}
        <p data-testid="feedback-provenance" className="mt-[2px] break-words text-muted-foreground">
          {item.sourceId} · {item.externalId} · received {received} · consent: {item.consent.basis} (recorded {localDate(item.consent.recordedAt)} by {item.consent.recordedBy})
        </p>
        {isHttpUrl(item.url) ? (
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="break-all text-primary-ink hover:underline">
            {item.url}
          </a>
        ) : null}
      </div>
    </li>
  );
}

export function ProposalCard({
  projectKey,
  proposal,
  tracker,
  defaultExpanded = false,
  highlighted = false,
  onConverted,
}: {
  projectKey: string;
  proposal: FeedbackProposal;
  tracker: FeedbackTrackerType | null;
  defaultExpanded?: boolean;
  highlighted?: boolean;
  /** Called with the issue ID after this card's Create issue succeeds, so the view can keep the card in sight. */
  onConverted?: (issueId: string) => void;
}) {
  const queryClient = useQueryClient();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [checked, setChecked] = useState<string[]>([]);
  const [mode, setMode] = useState<'none' | 'dismiss' | 'create'>('none');
  const [reason, setReason] = useState('');
  const [title, setTitle] = useState(proposal.title);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: feedbackQueryKey(projectKey) });
  const split = useMutation({
    mutationFn: () => postFeedbackSplit(projectKey, proposal.id, checked),
    onSuccess: async (result) => {
      setMessage(resultMessage(result));
      if (result.kind === 'ok') setChecked([]);
      await refresh();
    },
  });
  const dismiss = useMutation({
    mutationFn: () => postFeedbackDismiss(projectKey, proposal.id, reason.trim() || null),
    onSuccess: async (result) => {
      setMessage(resultMessage(result));
      if (result.kind === 'ok') setMode('none');
      await refresh();
    },
  });
  const approve = useMutation({
    mutationFn: (input: { title?: string; confirmRetry?: boolean }) => postFeedbackApprove(projectKey, proposal.id, input),
    onSuccess: async (result) => {
      setMessage(resultMessage(result));
      if (result.kind === 'ok') {
        setMode('none');
        onConverted?.(result.body.issue.issueId);
      }
      await refresh();
    },
  });

  const live = proposal.items.filter((item) => item.excerpt !== null);
  const isOpen = proposal.status === 'open';
  const conversion = proposal.conversion;
  const definitiveFailure = conversion?.state === 'failed' && conversion.definitive ? conversion.error : null;
  const busy = split.isPending || dismiss.isPending || approve.isPending;
  // The server refuses a split while a conversion is uncertain (an issue may already hold these items).
  const canSplit = !proposal.uncertain && checked.length >= 1 && checked.length <= live.length - 1;
  const trimmedTitle = title.trim();
  const titleValid = trimmedTitle.length >= 1 && trimmedTitle.length <= MAX_TITLE_CHARS;
  const trackerLabel = trackerName(conversion?.state === 'created' ? conversion.issue.tracker : tracker);

  const toggle = (id: string) => setChecked((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  const create = (input: { title?: string; confirmRetry?: boolean }) => {
    if (approve.isPending) return;
    approve.mutate(input);
  };

  return (
    <article
      data-testid="feedback-proposal"
      data-proposal-id={proposal.id}
      data-highlighted={highlighted ? 'true' : undefined}
      className={highlighted ? 'rounded-[6px] border border-primary-ink p-[10px]' : 'rounded-[6px] border border-border p-[10px]'}
    >
      <button
        type="button"
        data-testid="feedback-proposal-toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((value) => !value)}
        className="w-full text-left"
      >
        <span className="block break-words text-[13px] font-semibold text-foreground">{proposal.title}</span>
        <span className="block text-[12px] text-muted-foreground">
          {proposal.items.length} {proposal.items.length === 1 ? 'item' : 'items'} · {sourceIds(proposal.items) || 'no sources'} · updated {localDate(proposal.updatedAt)}
          {proposal.status !== 'open' ? ` · ${proposal.status}` : ''}
        </span>
      </button>

      {expanded ? (
        <div id={bodyId} className="mt-[8px]">
          <ul>
            {proposal.items.map((item) => (
              <ItemRow
                key={item.id}
                item={item}
                selectable={isOpen && item.excerpt !== null}
                checked={checked.includes(item.id)}
                onToggle={() => toggle(item.id)}
              />
            ))}
          </ul>

          {conversion?.state === 'created' ? (
            <div data-testid="feedback-converted" className="mt-[8px] flex flex-wrap items-baseline gap-x-[10px] text-[12px]">
              <span className="text-foreground">Created {conversion.issue.issueId}</span>
              <button
                type="button"
                className="text-primary-ink hover:underline"
                onClick={() => openIssueInWork(projectKey, conversion.issue.issueId)}
              >
                Open {conversion.issue.issueId} in Work
              </button>
              {isHttpUrl(conversion.issue.url) ? (
                <a href={conversion.issue.url} target="_blank" rel="noopener noreferrer" className="break-all text-primary-ink hover:underline">
                  {conversion.issue.url}
                </a>
              ) : null}
            </div>
          ) : null}

          {proposal.status === 'dismissed' && proposal.dismissal ? (
            <p data-testid="feedback-dismissed" className="mt-[8px] text-[12px] text-muted-foreground">
              Dismissed on {localDate(proposal.dismissal.at)} by {proposal.dismissal.by}
              {proposal.dismissal.reason ? ` · ${proposal.dismissal.reason}` : ''}
            </p>
          ) : null}

          {isOpen && proposal.uncertain ? (
            <div data-testid="feedback-uncertain" className="mt-[8px] text-[12px]">
              <p className="text-foreground">
                Overdeck could not confirm whether the earlier attempt created an issue. Search {trackerLabel} for “{proposal.title}” before you create it again.
              </p>
              <div className="mt-[6px] flex flex-wrap gap-x-[10px]">
                <button
                  type="button"
                  disabled={approve.isPending}
                  className="text-primary-ink hover:underline disabled:opacity-60"
                  onClick={() => create({ confirmRetry: true })}
                >
                  Create anyway
                </button>
                <button type="button" className="text-primary-ink hover:underline" onClick={() => setMode('dismiss')}>
                  Dismiss
                </button>
              </div>
            </div>
          ) : null}

          {isOpen && definitiveFailure !== null ? (
            <p data-testid="feedback-refused" className="mt-[8px] text-[12px] text-foreground">
              The tracker refused the issue: {definitiveFailure}
            </p>
          ) : null}

          {isOpen ? (
            <div className="mt-[8px] flex flex-wrap items-baseline gap-x-[10px] text-[12px]">
              <button
                type="button"
                disabled={!canSplit || busy}
                className="text-primary-ink hover:underline disabled:cursor-not-allowed disabled:opacity-60"
                onClick={() => split.mutate()}
              >
                Split selected
              </button>
              {!proposal.uncertain ? (
                <button type="button" className="text-primary-ink hover:underline" onClick={() => setMode('dismiss')}>
                  Dismiss
                </button>
              ) : null}
              {!proposal.uncertain ? (
                <button type="button" className="text-primary-ink hover:underline" onClick={() => setMode('create')}>
                  Create issue
                </button>
              ) : null}
            </div>
          ) : null}

          {isOpen && mode === 'dismiss' ? (
            <div className="mt-[8px] flex flex-wrap items-center gap-[8px] text-[12px]">
              <label className="flex min-w-0 flex-1 items-center gap-[6px]">
                <span className="text-muted-foreground">Reason (optional)</span>
                <input
                  type="text"
                  value={reason}
                  maxLength={MAX_REASON_CHARS}
                  onChange={(event) => setReason(event.target.value)}
                  className="min-w-0 flex-1 rounded-[4px] border border-border bg-transparent px-[6px] py-[2px] text-foreground"
                />
              </label>
              <button
                type="button"
                disabled={dismiss.isPending}
                className="text-primary-ink hover:underline disabled:opacity-60"
                onClick={() => dismiss.mutate()}
              >
                Confirm dismiss
              </button>
            </div>
          ) : null}

          {isOpen && mode === 'create' && !proposal.uncertain ? (
            <div className="mt-[8px] flex flex-wrap items-center gap-[8px] text-[12px]">
              <label className="flex min-w-0 flex-1 items-center gap-[6px]">
                <span className="text-muted-foreground">Issue title</span>
                <input
                  type="text"
                  value={title}
                  maxLength={MAX_TITLE_CHARS}
                  onChange={(event) => setTitle(event.target.value)}
                  className="min-w-0 flex-1 rounded-[4px] border border-border bg-transparent px-[6px] py-[2px] text-foreground"
                />
              </label>
              <button
                type="button"
                disabled={approve.isPending || !titleValid}
                className="text-primary-ink hover:underline disabled:cursor-not-allowed disabled:opacity-60"
                onClick={() => create({ title: trimmedTitle })}
              >
                Create issue in {trackerLabel}
              </button>
            </div>
          ) : null}

          {message ? (
            <p role="status" data-testid="feedback-message" className="mt-[6px] text-[12px] text-muted-foreground">
              {message}
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
