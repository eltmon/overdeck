/**
 * PAN-7110 WI-6: the text part of a conversation thread row (FR-2, FR-4 to
 * FR-6; D-10 to D-12). Presentational: no mutations and no store reads, but
 * for the connection line (`ConnectionBreakNote`), so the phone list can use it too. The caller passes the resolved status and
 * the nodes it owns (status mark, project mark, pane number, rename input).
 *
 * `member`, `branch` and `archived` rows draw line 1 (title), the meta line,
 * the note lines and the summary button. A `lane` row draws one line: its
 * full key, the role with its iteration, one badge, and the model. Where each
 * signal of today's row goes is the table "Where every signal goes" in
 * .pan/drafts/PAN-7110.md.
 */
import type { MouseEvent, ReactNode } from 'react';
import { CalendarClock, FileX, Info, Loader2, MonitorSmartphone, Star } from 'lucide-react';
import type { DisplayCurrency } from '@overdeck/contracts';

import { PullRequestBadge } from '../primitives/PullRequestBadge';
import type { Conversation } from './conversation-types';
import type { ThreadRow } from './conversation-thread';
import { conversationMetaSlots } from './conversationMeta';
import type { ConversationStatus } from './conversationStatus';
import { ConnectionBreakNote } from './ConnectionBreakNote';
import { ConversationProviderTag } from './ConversationProviderTag';
import { formatLocalWhen, formatSnoozeWake, isSnoozed, settledText } from './conversation-triage';
import { LANE_REPORT_TONE, LANE_ROLE_WORD, verdictBadgeText, verdictBadgeTone } from './laneBadge';
import { isOfflineLinked, LinkedMachineChip } from './LinkedConversationRow';
import { UnreadMark } from './UnreadMark';
import css from './styles/conversation-thread.module.css';

/** D-12: one muted sentence for a handoff that fell back to a summary fork. */
export const HANDOFF_FALLBACK_SENTENCE = 'Handoff failed. Started from a summary instead.';

export interface ConversationRowContentProps {
  row: ThreadRow<Conversation>;
  status: ConversationStatus;
  now: Date;
  display?: DisplayCurrency;
  density?: 'list' | 'phone';
  /** "Archiving…" or "Stopping…" replaces the meta line's items. */
  leaving?: 'archive' | 'stop' | null;
  /** The rename input, drawn in place of the title. */
  titleSlot?: ReactNode;
  /** An extra class on the title, e.g. the shimmer while the title regenerates. */
  titleClassName?: string;
  /** The project mark (All projects), before the title. */
  projectMark?: ReactNode;
  /** The pane number, after the title. */
  paneSlot?: ReactNode;
  /** A plain click on "Continued": open the source when it is in the list. A modified click follows the link. */
  onOpenSource?: (event: MouseEvent<HTMLAnchorElement>, parentId: number) => void;
  /** The summary button opens or closes the member. */
  onToggle?: () => void;
  /** PAN-7110 WI-9: a mouse came to rest on, or left, the title or lane key (the details card). */
  onTitleHover?: (resting: boolean) => void;
}

function hhmm(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

const roleAndIteration = (conv: Conversation) =>
  conv.laneRole ? `${LANE_ROLE_WORD[conv.laneRole]} ${conv.laneIteration ?? 1}` : null;

/** One badge: a judge's verdict, a builder's newest critic verdict (a link), else the report. */
function LaneBadge({ conv, linked = true }: { conv: Conversation; linked?: boolean }) {
  const isJudge = conv.laneRole === 'critic' || conv.laneRole === 'verifier';
  if (isJudge && conv.laneVerdict) {
    return <span className={`${css.badge} ${verdictBadgeTone(conv.laneVerdict.value)}`} data-testid="lane-badge">{verdictBadgeText(conv.laneVerdict).replace(/_/g, ' ')}</span>;
  }
  const latest = conv.laneRole === 'builder' ? conv.laneLatestVerdict ?? null : null;
  if (latest && !linked) {
    return <span className={`${css.badge} ${verdictBadgeTone(latest.value)}`} data-testid="lane-badge">{verdictBadgeText(latest).replace(/_/g, ' ')}</span>;
  }
  if (latest) {
    return (
      <a
        href={`/conv/${latest.criticRoute}`}
        aria-label={`open critic ${latest.criticId === null ? latest.criticRoute : `#${latest.criticId}`}`}
        className={`${css.badge} ${css.badgeLink} ${verdictBadgeTone(latest.value)}`}
        data-testid="lane-badge"
        onClick={(event) => event.stopPropagation()}
      >
        {verdictBadgeText(latest).replace(/_/g, ' ')}
      </a>
    );
  }
  if (conv.laneReport) {
    return <span className={`${css.badge} ${LANE_REPORT_TONE[conv.laneReport.status]}`} data-testid="lane-badge">{conv.laneReport.status.toUpperCase()}</span>;
  }
  return null;
}

/** Online linked, vault and continuity chips, with today's text and tooltip. */
function OwnerChip({ conv }: { conv: Conversation }) {
  if (conv.origin === 'vault') {
    const owner = conv.vaultOwnerLabel ?? 'another machine';
    return (
      <span className={css.chip} title={`Read-only copy from ${owner}`} aria-label={`Read-only copy from ${owner}`} data-testid="vault-owner-badge">
        <MonitorSmartphone size={10} /><span>{`from ${owner}`}</span>
      </span>
    );
  }
  if (conv.origin === 'linked') return <LinkedMachineChip conv={conv} />;
  const continuity = conv.vaultContinuity;
  if (!continuity) return null;
  const label = continuity.kind === 'forked-locally' ? continuity.parentOwnerLabel : continuity.ownerLabel;
  const title = continuity.kind === 'forked-locally'
    ? `Continued on ${label}. Local turns since then were saved as a fork (${continuity.forkVaultId.slice(0, 8)}).`
    : `Continued on ${label}.`;
  return (
    <span className={css.chip} title={title} aria-label={title} data-testid="vault-continuity-badge">
      <MonitorSmartphone size={10} /><span>{`continued on ${label}`}</span>
    </span>
  );
}

/** PAN-7712: when and why the thread was settled. The pull request is a link, but text on the phone, like every other one there. */
function Settled({ conv, text, title, phone }: { conv: Conversation; text: string; title: string; phone: boolean }) {
  const pr = conv.settledPullRequest;
  const [before, after] = pr && !phone ? text.split(`#${pr.number}`) : [text];
  return (
    <span data-meta="settled" className={css.settled} title={title}>
      {before}
      {pr && after !== undefined && (
        <>
          <a className={css.lead} href={pr.url} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>{`#${pr.number}`}</a>
          {after}
        </>
      )}
    </span>
  );
}

/** The optional note lines: an approval wait, a broken connection to Claude, a merged issue that needs somebody, a failed handoff, a lost transcript, an offline machine. */
function Notes({ conv, status, phone }: { conv: Conversation; status: ConversationStatus; phone: boolean }) {
  const offline = isOfflineLinked(conv);
  const saved = conv.savedCopyName ? hhmm(conv.savedCopyAt) : null;
  return (
    <>
      {status.approvalWait && (
        <span className={`${css.note} ${css.noteNeedsYou}`} data-note="approval" title={status.approvalWait}>
          <span>{status.approvalWait}</span>
        </span>
      )}
      <ConnectionBreakNote conv={conv} phone={phone} />
      {conv.issueNeed && (
        <span className={`${css.note} ${css.noteNeedsYou}`} data-note="issue-need" title={conv.issueNeed.details}>
          <span>{conv.issueNeed.text}</span>
        </span>
      )}
      {conv.forkFallbackReason && !conv.forkStatus && (
        <span
          className={css.note}
          data-note="fallback"
          title={`Intended handoff fell back to summary fork: ${conv.forkFallbackReason}. Look in ~/.overdeck/handoffs/ for the .rejected.md file to see what the authoring session emitted.`}
        >
          <Info size={10} aria-hidden="true" /><span>{HANDOFF_FALLBACK_SENTENCE}</span>
        </span>
      )}
      {conv.transcriptMissing && (
        <span
          className={`${css.note} ${css.noteStuck}`}
          data-note="transcript-missing"
          title="Transcript missing — this conversation had activity, but its history file no longer exists on disk. The history cannot be recovered."
        >
          <FileX size={10} aria-hidden="true" /><span>No transcript</span>
        </span>
      )}
      {offline && (
        <span className={css.note} data-note="offline">
          <span>{conv.savedCopyName ? `Offline, saved${saved ? ` ${saved}` : ''}` : 'Offline, no saved copy'}</span>
        </span>
      )}
    </>
  );
}

export function ConversationRowContent({
  row,
  status,
  now,
  display,
  density = 'list',
  leaving = null,
  titleSlot,
  titleClassName,
  projectMark,
  paneSlot,
  onOpenSource,
  onToggle,
  onTitleHover,
}: ConversationRowContentProps) {
  // Mouse only: a tap on a phone never opens the hover card.
  const hover = onTitleHover ? {
    onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType === 'mouse') onTitleHover(true); },
    onPointerLeave: () => onTitleHover(false),
  } : {};
  const { conv } = row;
  const title = conv.title ?? conv.name;
  const leavingItems = leaving ? (
    <span className={css.leaving}>
      <Loader2 size={10} className="animate-spin" aria-hidden="true" />
      <span>{leaving === 'archive' ? 'Archiving…' : 'Stopping…'}</span>
    </span>
  ) : null;

  if (row.kind === 'lane') {
    return (
      <span className={css.main} data-component="conversation-row-content" data-kind="lane" data-density={density}>
        <span className={css.laneLine} data-testid="lane-line">
          {/* The role and iteration, then the key; at 400 px or narrower the key moves onto its own first line. */}
          {roleAndIteration(conv) && <span className={css.role} data-testid="lane-role">{roleAndIteration(conv)}</span>}
          {/* The rename input takes the key's place, as it takes the title's on other rows. */}
          {titleSlot
            // The input sits in the key's own box, so it takes the key's line and width at every column width.
            ? <span className={`${css.key} ${css.keyEditing}`}>{titleSlot}</span>
            : <span className={css.key} data-testid="lane-key" {...hover}>{conv.laneKey ?? title}</span>}
          <LaneBadge conv={conv} linked={density !== 'phone'} />
          <span className={css.model} data-testid="row-model">{leavingItems ?? <ConversationProviderTag harness={conv.harness} model={conv.model} variant="nested" />}</span>
        </span>
        <Notes conv={conv} status={status} phone={density === 'phone'} />
      </span>
    );
  }

  const slots = conversationMetaSlots(conv, status, now, display);
  const linked = conv.origin === 'linked';
  const sourceTitle = row.parentTitle ?? conv.originalParentLabel ?? conv.parentConversationName ?? (row.parentId !== null ? `conversation ${row.parentId}` : null);
  // On the phone every control is a 44 px target, so Continued and the pull request are text there; the row's tap opens it.
  const phone = density === 'phone';
  const lead = row.lead === 'continued' && row.parentId !== null && phone ? (
    <span data-meta="lead" title={`Continued from ${sourceTitle}`}>Continued</span>
  ) : row.lead === 'continued' && row.parentId !== null ? (
    <a
      className={css.lead}
      href={`/conv/${row.parentId}`}
      title={`Continued from ${sourceTitle}`}
      data-meta="lead"
      onClick={(event) => {
        event.stopPropagation();
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0 || !onOpenSource) return;
        onOpenSource(event, row.parentId!);
      }}
    >
      Continued
    </a>
  ) : row.lead === 'side-branch' ? <span data-meta="lead">Side branch</span> : null;
  const scheduleCount = conv.scheduleCount ?? 0;
  const scheduleTitle = conv.nextScheduledRunAt
    ? `${scheduleCount} active schedule${scheduleCount === 1 ? '' : 's'} · next run ${new Date(conv.nextScheduledRunAt).toLocaleString()}`
    : '';
  const settled = row.kind === 'archived' ? null : settledText(conv, now);
  // The settle text takes the place of the relative time; a status word such as "Working" stays in front of it.
  const activity = (
    <>
      {(!settled || status.activityWord) && (
        <span data-meta="activity" className={!linked && /\d/.test(slots.activity.text) ? css.data : undefined} title={slots.activity.title}>{slots.activity.text}</span>
      )}
      {settled && <Settled conv={conv} text={settled} title={slots.activity.title} phone={phone} />}
    </>
  );
  const ownPullRequest = settled && conv.settledPullRequest?.url === conv.pullRequest?.url ? null : conv.pullRequest;
  const newAnswers = row.kind === 'archived' ? 0 : conv.newAnswerCount ?? 0;
  const items = leavingItems ?? (linked ? (
    <>
      <OwnerChip conv={conv} />
      {activity}
    </>
  ) : (
    <>
      {/* First, because an item that does not fit is dropped from the end. */}
      {newAnswers > 0 && <span data-meta="new-answers" className={css.newAnswers}>{newAnswers === 1 ? '1 new answer' : `${newAnswers} new answers`}</span>}
      {roleAndIteration(conv) && <span data-meta="role">{roleAndIteration(conv)}</span>}
      {conv.laneKey && <LaneBadge conv={conv} linked={!phone} />}
      {/* The phone row has always named its issue. */}
      {density === 'phone' && conv.issueId && <span data-meta="issue" className={css.data}>{conv.issueId}</span>}
      {row.latest && <span className={css.latestTag} data-meta="latest">Latest</span>}
      {lead}
      {activity}
      {ownPullRequest && (phone
        ? <span data-meta="pr" className={css.data}>#{ownPullRequest.number}</span>
        : <PullRequestBadge link={ownPullRequest} extraCount={Math.max(0, (conv.pullRequestCount ?? 1) - 1)} quiet />)}
      {slots.cost && <span data-meta="cost" className={css.data} title={slots.cost.title}>{slots.cost.text}</span>}
      {slots.diff && <span data-meta="diff" className={css.data} title={slots.diff.title}>{slots.diff.text}</span>}
      <OwnerChip conv={conv} />
      {conv.nextScheduledRunAt && (
        <span className={css.chip} title={scheduleTitle} aria-label={scheduleTitle} data-testid="schedule-badge">
          <CalendarClock size={10} /><span>{formatLocalWhen(conv.nextScheduledRunAt, now)}</span>
        </span>
      )}
      {isSnoozed(conv, now.getTime()) && conv.snoozedUntil && <span data-meta="snooze">{formatSnoozeWake(conv.snoozedUntil, now)}</span>}
    </>
  ));
  const stateClass = row.latest ? css.latest : row.inThread && row.kind === 'member' ? css.older : '';
  // PAN-7135: a lane returned above; an archived row has no mark either. The rename input takes the mark's place too.
  const unread = conv.unread === true && row.kind !== 'archived';
  const mutedClass = row.kind === 'archived' || isOfflineLinked(conv) ? css.muted : '';

  return (
    <span
      className={`${css.main} ${stateClass} ${mutedClass} ${unread ? css.isUnread : ''}`}
      data-component="conversation-row-content"
      data-kind={row.kind}
      data-density={density}
    >
      <span className={css.line1}>
        {projectMark}
        {(unread || row.unreadInside) && !titleSlot && <UnreadMark inside={!unread} />}
        {titleSlot ?? <span className={`${css.title} ${titleClassName ?? ''}`} data-testid="conversation-title" {...hover}>{title}</span>}
        {conv.isFavorited && <span className={css.fav} aria-label="Favorite" data-testid="favorite-star"><Star size={11} fill="currentColor" /></span>}
        {paneSlot}
      </span>
      <span className={css.meta} data-testid="conversation-meta-line" title={slots.title || undefined}>
        <span className={css.items}>{items}</span>
        {/* A linked row's items are its chip and activity; its model still sits at the end when it is known. */}
        {!leaving && (!linked || conv.model) && <span className={css.model} data-testid="row-model"><ConversationProviderTag harness={conv.harness} model={conv.model} variant="nested" /></span>}
      </span>
      <Notes conv={conv} status={status} phone={phone} />
      {row.summary && row.expanded !== null && onToggle && (
        <button
          type="button"
          className={css.summary}
          aria-expanded={row.expanded}
          aria-label={`${row.expanded ? 'Hide' : 'Show'} ${row.summary} of ${title}`}
          onClick={(event) => { event.stopPropagation(); onToggle(); }}
        >
          {row.summary}
        </button>
      )}
    </span>
  );
}
