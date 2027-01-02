/**
 * One entry of "To approve" (PAN-7881 WI-4): the whole message of somebody else, where it goes, which
 * model reads it, and the owner's decision. The same card shows an answer of Overdeck that the owner
 * wanted to see first (`kind: 'answer'`), and a message that a conversation prepared by itself (PAN-8348).
 *
 * Every text here was written by another person or a model: it renders as React text only.
 */
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { TO_APPROVE_REASON_MAX, TO_APPROVE_TEXT_MAX } from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { changePeople, filesToSend, holdEntry, keepKeys, roomOf, SERVICE_LABELS, storeAnswerFirst, switchOnAutomatic, useToApproveDrafts, writerOf, type Decision, type ToApproveDraft, type ToApproveEntry } from '../../lib/toApprove';
import { cn } from '../../lib/utils';
import { IssueDrawerAvailableContext } from '../drawer/issueDrawerAvailableContext';
import { IssueOpener } from '../issue-link/IssueOpener';
import { TrackerButton } from '../issue-link/TrackerButton';
import { RowButton } from '../home/sheet/RowButton';
import { AutomaticApproval, WorkSwitch } from './AutomaticApproval';
import { OutgoingApproval } from './OutgoingApproval';
import { ToApproveFiles } from './ToApproveFiles';

/** On the phone 16 px, below which iOS zooms the page into the field. */
const FIELD = 'w-full rounded-md border border-input bg-background px-2 py-1.5 text-[13px] text-foreground placeholder:text-muted-foreground max-sm:text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';
const TEXT = 'whitespace-pre-wrap break-words text-[13px] text-foreground';
/** Long text scrolls and is never cut. */
const LONG = 'max-h-64 overflow-y-auto overscroll-contain';

/** How long the card waits before it tries again to stop a countdown for an open field. */
const HOLD_RETRY_MS = 2_000;

const NO_DRAFT: ToApproveDraft = {};

function Folded({ label, open = false, children }: { label: string; open?: boolean; children: ReactNode }) {
  return (
    <details open={open} className="text-xs text-muted-foreground">
      <summary className="cursor-pointer max-sm:flex max-sm:min-h-touch max-sm:items-center">{label}</summary>
      <div className={cn('mt-1 border-l border-border pl-2', LONG)}>{children}</div>
    </details>
  );
}

/** A quote of a chat message is open, because the owner approves its words too (PAN-8023). */
function Quote({ entry: { quoted, quotedWriter, quoteMissing } }: { entry: ToApproveEntry }) {
  if (quoteMissing) return <p className="text-xs text-foreground">This message quotes another one that Overdeck cannot read. It is not passed on.</p>;
  if (quoted === null) return null;
  const words = <p className={TEXT}>{quoted}</p>;
  if (quotedWriter === undefined) return <Folded label={`Quoted message (${characters(quoted)})`}>{words}</Folded>;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <Folded open label={`Quoted message${quotedWriter === null ? ', writer not known' : ` of ${quotedWriter}`} (${characters(quoted)})`}>{words}</Folded>
      <p>Files of the quoted message are not passed on.</p>
    </div>
  );
}

const characters = (text: string): string => `${text.length} ${text.length === 1 ? 'character' : 'characters'}`;

/** The phone page has no drawer: there the issue still opens on its tracker (PAN-8027). */
function TargetIssue({ issueId, title, url }: { issueId: string; title: string | null | undefined; url: string | null | undefined }) {
  const drawer = useContext(IssueDrawerAvailableContext);
  const text = title ? `${issueId} ${title}` : issueId;
  if (drawer) {
    return (
      <>
        <IssueOpener issueId={issueId} trackerUrl={url ?? undefined} className="text-foreground [overflow-wrap:anywhere] max-sm:inline-flex max-sm:min-h-touch max-sm:items-center">{text}</IssueOpener>
        <TrackerButton issueId={issueId} url={url} className="mx-1 align-middle" />
      </>
    );
  }
  return url
    ? <a href={url} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">{text}<ExternalLink size={11} aria-hidden="true" className="ml-1 inline" /></a>
    : <span className="text-foreground">{text}</span>;
}

function Target({ entry }: { entry: ToApproveEntry }) {
  const { target } = entry;
  const where = target.bot
    ? <>For the bot <span className="text-foreground">{target.bot.name}</span>{target.projectKey !== null && <> in <span className="text-foreground">{target.projectName ?? target.projectKey}</span></>}. Approving passes the message on. What the bot wants to change still waits for you.</>
    : target.issueId !== null
    ? <>
        For the issue{' '}
        <TargetIssue issueId={target.issueId} title={target.issueTitle} url={target.issueUrl} />
        . The agent also reads the text of this issue.
      </>
    : target.conversation !== null
      ? <>For the conversation <span className="text-foreground">{target.conversationTitle ?? target.conversation}</span>.</>
      : target.projectKey !== null
        ? <>Starts a conversation in <span className="text-foreground">{target.projectName ?? target.projectKey}</span>.</>
        : null;
  return (
    <div className="space-y-0.5 text-xs text-muted-foreground">
      {where && <div className="break-words">{where}</div>}
      {target.model && (
        <p className="break-words">Read by <span className="font-mono-ui text-foreground">{target.model}</span>{target.plan ? ` (${target.plan})` : ''}.</p>
      )}
      {target.ended && <p className="text-foreground">The work this belongs to has ended. Approving starts new work if the rules allow it.</p>}
    </div>
  );
}

/** Where a message that a conversation prepared goes, and what it took the place of. */
function Prepared({ entry, now }: { entry: ToApproveEntry; now: Date }) {
  const { to, replaced } = entry.prepared!;
  const room = roomOf(entry);
  return (
    <div className="space-y-0.5 break-words text-xs text-muted-foreground">
      <p>
        {to === null ? `It starts a new message in the ${room}.` : `It goes into the thread of ${to.writer === null ? 'your' : `${to.writer}’s`} message (${formatRelativeTime(to.at, now)}).`}
        {` Everybody in the ${room} can read it once it is sent.`}
      </p>
      {replaced && <p className="text-foreground">It takes the place of an earlier message that you did not send.{replaced.trouble !== null && ` The last try to send that one ended with: ${replaced.trouble}`}</p>}
    </div>
  );
}

export interface ToApproveCardProps {
  readonly entry: ToApproveEntry;
  /** Why the owner's last try did not work. */
  readonly problem?: string;
  readonly busy: boolean;
  /** Shows the box that selects the entry for "Approve selected". */
  readonly selectable: boolean;
  /** Marks the entry that a notification opened. */
  readonly marked?: boolean;
  /** Automatic approval is paused for everybody (PAN-8246). */
  readonly paused?: boolean;
  /** `withoutFiles`: an answer goes without the files that the card shows. */
  onApprove(entry: ToApproveEntry, withoutFiles?: boolean): void;
  onDecline(entry: ToApproveEntry, reason: string): void;
  /** Changes something about an entry that goes on waiting. True when the machine took it, after the list was read again. */
  onAdjust(entry: ToApproveEntry, run: () => Promise<Decision>): Promise<boolean>;
}

export function ToApproveCard({ entry, problem, busy, selectable, marked = false, paused = false, onApprove, onDecline, onAdjust }: ToApproveCardProps) {
  const now = useNow(60_000);
  const draft = useToApproveDrafts((state) => state.drafts[entry.id]) ?? NO_DRAFT;
  const change = useToApproveDrafts((state) => state.change);
  const field = useRef<HTMLTextAreaElement>(null);
  const headingId = useId();
  const writer = writerOf(entry);
  const answer = entry.kind === 'answer';
  const Approval = answer ? OutgoingApproval : AutomaticApproval;
  const isPrepared = entry.prepared !== undefined;
  const heading = isPrepared ? `Message from ${entry.target.conversationTitle ?? 'your conversation'}` : answer ? `Answer to ${writer}` : writer;
  const fieldLabel = isPrepared ? `The message to ${entry.placeLabel}` : answer ? `The answer to ${writer}` : `The text that Overdeck gets from ${writer}`;
  const send = entry.mixed ? `Send it to the ${roomOf(entry)}` : 'Send';
  const files = filesToSend(entry);
  const withFiles = files === 0 ? '' : ` with ${files} ${files === 1 ? 'file' : 'files'}`;
  const isSending = busy || entry.status === 'sending';
  // The machine is asked to change something about this entry.
  const [isAdjusting, setIsAdjusting] = useState(false);
  const locked = isSending || isAdjusting;
  // The owner approves the files that the card shows.
  const loadingFiles = entry.attachments?.state === 'loading';
  const editing = typeof draft.text === 'string';
  const cannotSend = locked || loadingFiles || (editing && draft.text?.trim() === '');
  const declining = typeof draft.decline === 'string';
  // Their door posts nothing (D-10 of PAN-7886), so an answer would reach nobody (PAN-8543).
  const toldNothing = entry.service === 'machine' || entry.service === 'app';
  const edited = editing && draft.text !== entry.text;
  // The writer changed the message while the owner edited the text before it.
  const changedMeanwhile = editing && draft.editedFrom !== entry.revision;
  const projects = entry.target.projects;
  const projectMissing = projects.length > 0 && !draft.projectKey;
  const trouble = problem ?? entry.lastError;
  const countsUntil = entry.automatic?.countdown?.endsAt ?? null;
  const counting = countsUntil !== null;
  const answerFirst = counting ? entry.answerFirst : draft.answerFirst ?? entry.answerFirst;

  // The countdown that this card stopped for an open field.
  const stoppedFor = useRef<string | null>(null);
  const adjust = async (run: () => Promise<Decision>, then?: () => void) => {
    setIsAdjusting(true);
    const isDone = await onAdjust(entry, run);
    setIsAdjusting(false);
    if (isDone) then?.();
  };
  const hold = () => holdEntry(entry);
  // The machine has the choice now, so what this page kept must not win over it later.
  const forgetChoice = () => change(entry.id, { answerFirst: undefined });
  // A message must not go on while the owner writes about it.
  const stopFirst = (then: () => void) => {
    if (!counting) return then();
    // The field may open before the list without this countdown is on the page.
    stoppedFor.current = countsUntil;
    void adjust(hold, then);
  };
  const edit = () => stopFirst(() => {
    change(entry.id, { text: entry.text, editedFrom: entry.revision, decline: null });
    requestAnimationFrame(() => field.current?.focus());
  });

  // It was switched on somewhere else while a field is open here. A stop that failed is tried again until zero.
  // It looks after every render, and `stoppedFor` lets each countdown through once.
  const isWriting = editing || declining;
  const [, setFailedStops] = useState(0);
  useEffect(() => {
    if (!isWriting || countsUntil === null || stoppedFor.current === countsUntil) return;
    stoppedFor.current = countsUntil;
    void onAdjust(entry, () => holdEntry(entry)).then((isStopped) => {
      if (isStopped || Date.now() + HOLD_RETRY_MS > Date.parse(countsUntil)) return;
      setTimeout(() => {
        stoppedFor.current = null;
        setFailedStops((times) => times + 1);
      }, HOLD_RETRY_MS);
    });
  });

  return (
    <article
      aria-labelledby={headingId}
      data-testid="to-approve-card"
      data-entry-id={entry.id}
      // The page's own click handlers must not act on this card.
      onClick={(event) => event.stopPropagation()}
      className={cn('min-w-0 space-y-2 rounded-md border bg-card px-3 py-2.5 max-sm:[&_button]:min-h-touch', marked ? 'border-ring' : 'border-border')}
    >
      <header className="flex items-start gap-2">
        {selectable && (
          <label className="-my-1 flex items-center max-sm:min-h-touch max-sm:min-w-8">
            <input
              type="checkbox"
              aria-label={isPrepared ? `Select the message to ${entry.placeLabel}` : `Select the message of ${writer}`}
              checked={draft.selected === true}
              disabled={locked || loadingFiles}
              onChange={(event) => change(entry.id, { selected: event.target.checked })}
              className="h-4 w-4 accent-primary"
            />
          </label>
        )}
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="break-words text-[13px] font-medium text-foreground">{heading}</h3>
          <p className="break-words text-[11.5px] text-muted-foreground">
            {SERVICE_LABELS[entry.service]} · {entry.placeLabel} · {formatRelativeTime(entry.arrivedAt, now)}
          </p>
        </div>
      </header>

      {isPrepared && <Prepared entry={entry} now={now} />}

      {answer && entry.answers !== null && <Folded label={`The message it answers (${characters(entry.answers)})`}><p className={TEXT}>{entry.answers}</p></Folded>}

      {entry.mixed && <p className="text-xs text-foreground">Something else was written in the conversation during this turn. Read the whole text before you send it: it may be about something private.</p>}
      {(!editing || changedMeanwhile) && <p data-testid="to-approve-text" className={cn(TEXT, LONG)}>{entry.text.trim() === '' ? <span className="text-muted-foreground">(no text)</span> : entry.text}</p>}
      {changedMeanwhile && <p className="text-xs text-foreground">Above is the new text. Below is your edit of the text before it.</p>}
      {editing && (
        <textarea
          ref={field}
          aria-label={fieldLabel}
          value={draft.text ?? ''}
          rows={6}
          maxLength={TO_APPROVE_TEXT_MAX}
          disabled={locked}
          onChange={(event) => change(entry.id, { text: event.target.value })}
          onKeyDown={keepKeys}
          className={cn(FIELD, 'resize-y')}
        />
      )}

      <Quote entry={entry} />
      {entry.thread !== null && entry.thread.messages.length > 0 && (
        <Folded label={`Earlier in the thread (${entry.thread.messages.length}${entry.thread.more ? ' of more' : ''} messages, ${characters(entry.thread.messages.map(({ text }) => text).join(''))})`}>
          <ul className="space-y-1.5">
            {entry.thread.messages.map((message, index) => (
              <li key={index}><span className="block">{message.fromBot ? 'A bot' : message.user ?? 'Somebody'}</span><p className={TEXT}>{message.text}</p></li>
            ))}
          </ul>
        </Folded>
      )}
      <ToApproveFiles entry={entry} />
      {entry.repeats > 1 && <p className="text-xs text-muted-foreground">Sent {entry.repeats} times.</p>}

      {!answer && <Target entry={entry} />}
      {projects.length > 0 && (
        <label className="block space-y-1 text-xs text-muted-foreground">
          <span>The message names no project. Start it in</span>
          <select
            value={draft.projectKey ?? ''}
            disabled={locked}
            onChange={(event) => change(entry.id, { projectKey: event.target.value })}
            className={cn(FIELD, 'max-sm:min-h-touch')}
          >
            <option value="" disabled>Choose a project</option>
            {projects.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
      )}

      {trouble && <p role="alert" className="break-words text-xs text-destructive">{trouble}{problem && counting && isWriting ? ' The countdown still runs, and Overdeck tries again to stop it.' : ''}</p>}

      {answerFirst !== null && (
        <label className="flex items-center gap-2 text-xs text-foreground max-sm:min-h-touch">
          <input
            type="checkbox"
            checked={answerFirst}
            disabled={locked}
            onChange={(event) => {
              const { checked } = event.target;
              // A countdown can start without a press on this card, so the machine must have the choice before.
              if (entry.automatic) void adjust(() => storeAnswerFirst(entry, checked), forgetChoice);
              else change(entry.id, { answerFirst: checked });
            }}
            className="h-4 w-4 accent-primary"
          />
          Show me the answer first
        </label>
      )}

      <Approval
        entry={entry}
        paused={paused}
        disabled={locked}
        onSwitchOn={(seconds) => void adjust(() => switchOnAutomatic(entry, seconds, draft.answerFirst), forgetChoice)}
        onRemove={(id) => void adjust(() => changePeople({ id, remove: true }))}
      />
      <WorkSwitch entry={entry} disabled={locked} onChange={(asker, mayStartWork) => void adjust(() => changePeople({ asker, mayStartWork }))} />
      {entry.newOnesGoOut && <p data-testid="to-approve-new-ones" className="break-words text-xs text-muted-foreground">New messages like this go out by themselves. This one waits from before.</p>}

      {declining ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            onDecline(entry, draft.decline ?? '');
          }}
        >
          {toldNothing ? (
            <p className="break-words text-xs text-foreground">{writer} is told nothing. It read only that this waits for you.</p>
          ) : (
            <input
              aria-label={`Answer to ${writer} (optional)`}
              placeholder={`Answer to ${writer} (optional)`}
              value={draft.decline ?? ''}
              maxLength={TO_APPROVE_REASON_MAX}
              disabled={locked}
              autoFocus
              onChange={(event) => change(entry.id, { decline: event.target.value })}
              onKeyDown={keepKeys}
              className={cn(FIELD, 'max-sm:min-h-touch')}
            />
          )}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={locked} autoFocus={toldNothing} className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50">Decline the message</button>
            <RowButton variant="quiet" disabled={locked} onClick={() => change(entry.id, { decline: null })}>Cancel</RowButton>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <RowButton variant="primary" disabled={cannotSend || projectMissing} onClick={() => onApprove(entry)}>
            {isSending ? 'Sending…' : counting ? (answer ? 'Send now' : 'Approve now') : answer ? `${edited ? `Send the edited ${isPrepared ? 'message' : 'answer'}` : send}${withFiles}` : edited ? 'Approve the edited text' : 'Approve'}
          </RowButton>
          {files > 0 && <RowButton disabled={cannotSend} onClick={() => onApprove(entry, true)}>Send without the files</RowButton>}
          {editing && <RowButton disabled={locked} onClick={() => change(entry.id, { text: null })}>Undo the edit</RowButton>}
          {!editing && !entry.fixedText && <RowButton disabled={locked} onClick={edit}>Edit</RowButton>}
          {answer
            ? <RowButton variant="quiet" disabled={locked} onClick={() => onDecline(entry, '')}>Do not send</RowButton>
            : <RowButton variant="quiet" disabled={locked} onClick={() => stopFirst(() => change(entry.id, { decline: '' }))}>Decline</RowButton>}
          {counting && <RowButton disabled={locked} onClick={() => void adjust(hold)}>Wait for me</RowButton>}
        </div>
      )}
    </article>
  );
}
