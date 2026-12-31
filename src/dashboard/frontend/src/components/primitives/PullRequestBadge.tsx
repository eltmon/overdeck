import type { DerivedPrChecksState, PullRequestLink } from '@overdeck/contracts';
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react';
import { cn } from '../../lib/utils';

export type PullRequestBadgeTone = 'muted' | 'info' | 'warning' | 'success' | 'destructive';

/** The fields the badge reads — a stored conversation link, or an issue's derived PR. */
export type PullRequestBadgeLink = Pick<PullRequestLink, 'url' | 'number' | 'repository'> & {
  /** An issue's own PR may have checks that nobody has read yet. */
  snapshot: (Omit<NonNullable<PullRequestLink['snapshot']>, 'checks'> & { checks: DerivedPrChecksState }) | null;
};

/**
 * PAN-3822 tone law: blue = open (a machine is working), amber = a human must
 * act on review, emerald = merged, destructive = closed unmerged, muted = draft
 * or not yet synced. Failing checks never change the tone (one colored signal
 * per row); they show as a glyph and in the tooltip.
 */
export function pullRequestBadgeTone(link: PullRequestBadgeLink): PullRequestBadgeTone {
  const snapshot = link.snapshot;
  if (!snapshot) return 'muted';
  if (snapshot.state === 'merged') return 'success';
  if (snapshot.state === 'closed') return 'destructive';
  if (snapshot.isDraft) return 'muted';
  if (snapshot.reviewState === 'changes-requested' || snapshot.reviewState === 'review-requested') return 'warning';
  return 'info';
}

const CHECKS_LABEL = { green: 'checks passing', red: 'checks failing', pending: 'checks pending', unknown: 'checks not known' } as const;
const REVIEW_LABEL = {
  approved: 'approved',
  'changes-requested': 'changes requested',
  'review-requested': 'review requested',
  commented: 'commented',
} as const;

export function pullRequestBadgeLabel(link: PullRequestBadgeLink): string {
  const snapshot = link.snapshot;
  const parts = [`${link.repository} #${link.number}`, snapshot ? snapshot.state : 'not synced yet'];
  if (snapshot?.isDraft) parts.push('draft');
  if (snapshot) parts.push(CHECKS_LABEL[snapshot.checks]);
  if (snapshot && snapshot.reviewState !== 'none') parts.push(REVIEW_LABEL[snapshot.reviewState]);
  if (snapshot?.title) parts.push(snapshot.title);
  return parts.join(' · ');
}

const TONE_CLASSES: Record<PullRequestBadgeTone, string> = {
  muted: 'badge-bg-muted badge-border-muted text-muted-foreground',
  info: 'badge-bg-info badge-border-info text-info-foreground',
  warning: 'badge-bg-warning badge-border-warning text-warning-foreground',
  success: 'badge-bg-success badge-border-success text-success-foreground',
  destructive: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
};

/** Compact mark: the tone's text colour only, with no border or fill (PAN-6564). */
const TONE_TEXT_CLASSES: Record<PullRequestBadgeTone, string> = {
  muted: 'text-muted-foreground',
  info: 'text-info-foreground',
  warning: 'text-warning-foreground',
  success: 'text-success-foreground',
  destructive: 'text-destructive-foreground',
};

function StateIcon({ link }: { link: PullRequestBadgeLink }) {
  const state = link.snapshot?.state;
  if (state === 'merged') return <GitMerge size={10} aria-hidden />;
  if (state === 'closed') return <GitPullRequestClosed size={10} aria-hidden />;
  if (link.snapshot?.isDraft) return <GitPullRequestDraft size={10} aria-hidden />;
  return <GitPullRequest size={10} aria-hidden />;
}

/**
 * The effective pull request of a conversation, rendered from its stored
 * snapshot (no live forge read). Clicking opens the PR and never selects the
 * surrounding row. `extraCount` appends `+N` for additional live links.
 *
 * `compact` (PAN-6564, the conversation row's narrow meta tail) draws only
 * `#N` in the tone's text colour, in `font-mono-ui`: no icon, border or
 * padding, so a 4-digit PR is 30px and fits the 34px tail. The failing-checks mark and the `+N` count move into the
 * tooltip; the tone law is unchanged.
 */
export function PullRequestBadge({ link, extraCount = 0, compact = false, quiet = false, className }: {
  link: PullRequestBadgeLink;
  extraCount?: number;
  compact?: boolean;
  /** PAN-7110: the thread row's muted mark, a 10 px state icon and `#N`; the tone and count move into the tooltip. */
  quiet?: boolean;
  className?: string;
}) {
  const tone = pullRequestBadgeTone(link);
  const baseLabel = pullRequestBadgeLabel(link);
  const label = (compact || quiet) && extraCount > 0 ? `${baseLabel} · +${extraCount} more linked` : baseLabel;
  const open = () => { window.open(link.url, '_blank', 'noopener,noreferrer'); };
  // A span with role="link", not an <a>: conversation rows are <button>s, and
  // interactive content may not nest inside a button (same as the row's stop control).
  // In a row that is a link (PAN-8072) the click is also prevented, or the browser follows the row's address.
  return (
    <span
      role="link"
      tabIndex={0}
      title={label}
      aria-label={label}
      data-href={link.url}
      data-tone={tone}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); open(); }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          open();
        }
      }}
      className={quiet ? cn('inline-flex shrink-0 cursor-pointer items-center gap-[2px] font-mono-ui text-[10px] leading-4 tabular-nums text-muted-foreground hover:underline', className) : cn(
        compact
          ? 'inline-flex shrink-0 cursor-pointer items-center font-mono-ui text-[10px] leading-4 tabular-nums hover:underline'
          : 'inline-flex shrink-0 cursor-pointer items-center gap-[3px] rounded-[4px] border px-1.5 text-[10px] leading-4 hover:underline',
        compact ? TONE_TEXT_CLASSES[tone] : TONE_CLASSES[tone],
        className,
      )}
    >
      {quiet ? (
        <>
          <StateIcon link={link} />
          <span>#{link.number}</span>
        </>
      ) : compact ? (
        <span>#{link.number}</span>
      ) : (
        <>
          <StateIcon link={link} />
          <span>#{link.number}</span>
          {link.snapshot?.checks === 'red' && <span aria-hidden>×</span>}
          {extraCount > 0 && <span className="text-muted-foreground">+{extraCount}</span>}
        </>
      )}
    </span>
  );
}
