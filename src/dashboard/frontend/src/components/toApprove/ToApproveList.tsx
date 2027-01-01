/**
 * What the desktop panel and the phone tab of "To approve" show (PAN-7881 WI-4): the one-time notice,
 * the entries that wait, oldest first, and under them the last ones that ended.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ToApproveStatus } from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import {
  approveEntry,
  declineEntry,
  markNoticeSeen,
  SERVICE_LABELS,
  TO_APPROVE_NOTICE,
  useToApproveDrafts,
  writerOf,
  type Decision,
  type ToApproveDecided,
  type ToApproveEntry,
  type ToApproveFeed,
} from '../../lib/toApprove';
import { TO_APPROVE_QUERY_KEY } from '../../lib/watchedFeedKeys';
import { RowButton } from '../home/sheet/RowButton';
import { AutomaticSummary } from './AutomaticApproval';
import { ToApproveCard } from './ToApproveCard';

const OUTCOMES: Partial<Record<ToApproveStatus, string>> = {
  sent: 'Approved', declined: 'Declined', withdrawn: 'Deleted by the writer', expired: 'Not answered within 7 days', disconnected: 'Deleted, because you disconnected the account',
};
const ANSWER_OUTCOMES: Partial<Record<ToApproveStatus, string>> = {
  sent: 'Sent', declined: 'Not sent', expired: 'Not answered within 7 days', disconnected: 'Deleted, because you disconnected the account',
  // Only a message that a conversation prepared can end like this (PAN-8348).
  withdrawn: 'Replaced by a newer message',
};

function outcomeOf({ kind, status, service, automaticAfter }: ToApproveDecided): string {
  const answer = kind === 'answer';
  if (automaticAfter !== undefined) return `${answer ? 'Sent' : 'Approved'} automatically after ${automaticAfter} s`;
  if (status === 'disconnected' && service === 'shared-session') return 'Ended, because the shared session ended';
  return (answer ? ANSWER_OUTCOMES : OUTCOMES)[status] ?? status;
}

function DecidedRow({ entry, marked }: { entry: ToApproveDecided; marked: boolean }) {
  const now = useNow(60_000);
  const answer = entry.kind === 'answer';
  const who = entry.prepared ? 'Message from your conversation' : answer ? `Answer to ${writerOf(entry)}` : writerOf(entry);
  const text = 'whitespace-pre-wrap break-words text-foreground';
  return (
    <li data-testid="to-approve-decided-row" data-entry-id={entry.id} className={`space-y-1 rounded-md border px-3 py-2 text-xs ${marked ? 'border-ring' : 'border-border'}`}>
      <p className="break-words text-muted-foreground">
        <span className="font-medium text-foreground">{outcomeOf(entry)}</span>
        {` · ${who} · ${SERVICE_LABELS[entry.service]} · ${entry.placeLabel} · ${formatRelativeTime(entry.endedAt, now)}`}
      </p>
      <div className="max-h-40 overflow-y-auto overscroll-contain">
        {entry.editedText !== null && <p className="text-muted-foreground">{answer ? 'Overdeck wrote' : `${writerOf(entry)} wrote`}</p>}
        {entry.status !== 'disconnected' && <p className={text}>{entry.text.trim() === '' ? '(no text)' : entry.text}</p>}
        {entry.editedText !== null && <><p className="mt-1.5 text-muted-foreground">Your edit</p><p className={text}>{entry.editedText}</p></>}
      </div>
      {entry.files !== undefined && entry.files.passedOn.length > 0 && <p className="break-words text-muted-foreground">{`${answer ? 'Sent' : 'Passed on'}: ${entry.files.passedOn.join(', ')}`}</p>}
      {entry.files !== undefined && entry.files.left.length > 0 && (
        <p className="break-words text-muted-foreground">{`${answer ? 'Not sent' : 'Not passed on'}: ${entry.files.left.map(({ name, why }) => `${name} (${why})`).join(', ')}`}</p>
      )}
      {entry.reason !== null && <p className="break-words text-muted-foreground">{entry.status === 'declined' ? 'You answered: ' : ''}{entry.reason}</p>}
    </li>
  );
}

export function ToApproveList({ feed, entryId = null }: { feed: ToApproveFeed; entryId?: string | null }) {
  const queryClient = useQueryClient();
  const drafts = useToApproveDrafts((state) => state.drafts);
  const dropDraft = useToApproveDrafts((state) => state.drop);
  const change = useToApproveDrafts((state) => state.change);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  /** How many changes the machine has not answered yet, such as "Show me the answer first". */
  const [adjusting, setAdjusting] = useState(0);
  // Entry id → what the last try answered.
  const [notes, setNotes] = useState<Record<string, string>>({});
  const { entries, decided } = feed;
  const selected = entries.filter((entry) => entry.status === 'waiting' && drafts[entry.id]?.selected);
  const several = entries.length > 1;

  /** One after the other, in the order shown; one that fails stops no other. */
  const decide = async (chosen: readonly ToApproveEntry[], run: (entry: ToApproveEntry) => Promise<Decision>) => {
    setBusy((now) => new Set([...now, ...chosen.map(({ id }) => id)]));
    setNotes((now) => Object.fromEntries(Object.entries(now).filter(([id]) => entries.some((entry) => entry.id === id) && !chosen.some((entry) => entry.id === id))));
    for (const entry of chosen) {
      const result = await run(entry);
      const note = result.ok ? (result.nothingStarted === null ? null : `Nothing started: ${result.nothingStarted}`) : result.problem;
      if (note !== null) setNotes((now) => ({ ...now, [entry.id]: note }));
      if (result.ok) dropDraft(entry.id);
      else change(entry.id, { selected: false });
      await queryClient.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY });
      setBusy((now) => new Set([...now].filter((id) => id !== entry.id)));
    }
  };
  /** The entry goes on waiting, so what the owner typed stays. */
  const adjust = async ({ id }: ToApproveEntry, run: () => Promise<Decision>): Promise<boolean> => {
    setNotes((now) => Object.fromEntries(Object.entries(now).filter(([other]) => other !== id)));
    setAdjusting((count) => count + 1);
    const result = await run();
    if (!result.ok) setNotes((now) => ({ ...now, [id]: result.problem }));
    await queryClient.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY });
    setAdjusting((count) => count - 1);
    return result.ok;
  };
  const approve = (chosen: readonly ToApproveEntry[], withoutFiles = false) => decide(chosen, (entry) => approveEntry(entry, useToApproveDrafts.getState().drafts[entry.id], withoutFiles));

  const ended = Object.entries(notes).filter(([id]) => !entries.some((entry) => entry.id === id));

  return (
    <div className="space-y-2">
      {feed.othersCanWrite && !feed.noticeSeen && (
        <div data-testid="to-approve-notice" className="space-y-2 rounded-md border border-border bg-card px-3 py-2.5 max-sm:[&_button]:min-h-touch">
          <p className="text-[13px] text-foreground">{TO_APPROVE_NOTICE}</p>
          <RowButton onClick={() => void markNoticeSeen(queryClient)}>Got it</RowButton>
        </div>
      )}
      {ended.map(([id, note]) => <p key={id} role="alert" className="break-words px-1 text-xs text-foreground">{note}</p>)}
      {several && selected.length > 0 && (
        <div className="flex items-center gap-2 max-sm:[&_button]:min-h-touch">
          <RowButton variant="primary" disabled={busy.size > 0 || adjusting > 0} onClick={() => void approve(selected)}>{`Approve selected (${selected.length})`}</RowButton>
        </div>
      )}
      <AutomaticSummary entries={entries} />
      {entries.length === 0
        ? <p className="px-1 py-2 text-xs text-muted-foreground">No message waits for you.</p>
        : entries.map((entry) => (
          <ToApproveCard
            key={entry.id}
            entry={entry}
            problem={notes[entry.id]}
            busy={busy.has(entry.id)}
            selectable={several}
            marked={entry.id === entryId}
            paused={feed.paused}
            onAdjust={adjust}
            onApprove={(one, withoutFiles) => void approve([one], withoutFiles)}
            onDecline={(one, reason) => void decide([one], (entry) => declineEntry(entry, reason))}
          />
        ))}
      {decided.length > 0 && (
        <details open={decided.some(({ id }) => id === entryId) || undefined}>
          <summary className="cursor-pointer px-1 py-1 text-xs text-muted-foreground max-sm:flex max-sm:min-h-touch max-sm:items-center">Decided ({decided.length})</summary>
          <ul className="mt-1 space-y-2">
            {decided.map((entry) => <DecidedRow key={entry.id} entry={entry} marked={entry.id === entryId} />)}
          </ul>
        </details>
      )}
    </div>
  );
}
