/**
 * The waiting line of a target on the page (PAN-8212): the jobs of one caller that wait, with their place, their end and a way to
 * cancel them, and how many jobs a target does at once.
 *
 * The server decides whose jobs a reader gets, and who can cancel one or change a limit. A place says how many are before it, and
 * never who they are or what they do. Without access nothing is here.
 *
 * The mockup is docs/design/pan-8212-queue-controls-mockup.html.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { DelegationLogRecord, DelegationQueueTicket, DelegationTarget, TargetLoad } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { cn } from '../../../lib/utils';
import { useConfirm } from '../../DialogProvider';
import Button from '../../primitives/Button';
import { cancelDelegation, DELEGATION_LOG_KEY, useWaitingDelegations } from './log-data';
import { setLimit, TARGETS_KEY, TagsError, useLimitHistory, useTargets } from './tags-data';

export const ROW_BUTTON = 'min-h-8 shrink-0 rounded-[var(--radius-sm)] border border-border bg-card px-2.5 text-[12px] text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 max-sm:min-h-11';
const TALL = 'max-sm:min-h-11';
const FIELD = 'min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';

/** With the day when it is not today. */
function clock(at: string, now: Date): string {
  const date = new Date(at);
  return date.toLocaleString([], { ...(date.toDateString() === now.toDateString() ? {} : { weekday: 'short' }), hour: '2-digit', minute: '2-digit' });
}

/** The place of a job, for whoever asked for it. */
export function placeText({ target, limit, active, position, deadlineAt }: DelegationQueueTicket, now: Date): string {
  return `${position === 1 ? 'Next' : `Number ${position}`} in line for ${target}, ${limit === null ? active : `${active} of ${limit}`} at work. It waits until ${clock(deadlineAt, now)}.`;
}

/** How long a job stood in the line, once it does no more; null when it never did. */
export function waitedText({ state, decisions, startedAt, endedAt }: DelegationLogRecord): string | null {
  const joined = decisions.findLast(({ kind }) => kind === 'waiting');
  const until = startedAt ?? endedAt;
  if (state === 'queued' || joined === undefined || until === null) return null;
  const seconds = Math.max(0, Math.round((Date.parse(until) - Date.parse(joined.at)) / 1000));
  return `${seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`} in line, then it ${startedAt === null ? 'ended without a start' : 'started'}`;
}

/** Cancels a job that waits, after a question. The server lets it win once: a job that has started is not stopped here. */
export function useCancelWaiting(record: DelegationLogRecord, onSettled: () => void) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const cancel = useMutation({
    networkMode: 'always',
    mutationFn: () => cancelDelegation(record),
    onSuccess: ({ code, error }) => { if (code === 'canceled') toast.success('Canceled. Nothing was started.'); else toast.error(error ?? 'The delegation changed.'); },
    onError: () => toast.error('The cancellation did not reach Overdeck. The delegation may still start.'),
    onSettled: () => {
      onSettled();
      void queryClient.invalidateQueries({ queryKey: [DELEGATION_LOG_KEY] });
    },
  });
  const ask = async () => {
    if (await confirm({
      title: 'Cancel this delegation?', message: `${record.summary}\n\n${record.target.label} will not start it.`,
      confirmLabel: 'Cancel the delegation', cancelLabel: 'Keep it', variant: 'destructive',
    })) cancel.mutate();
  };
  return { ask: () => void ask(), isPending: cancel.isPending };
}

function WaitingJob({ record, place, onCanceled }: { record: DelegationLogRecord; place: string; onCanceled: () => void }) {
  const cancel = useCancelWaiting(record, onCanceled);
  return (
    <li data-component="waiting-job" className="flex items-center gap-3 border-t border-border py-1.5">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span title={record.summary} className="line-clamp-1 text-foreground">{record.summary}</span>
        <span className="block text-muted-foreground">{place}</span>
      </span>
      <button type="button" aria-label={`Cancel: ${record.summary}`} disabled={cancel.isPending} onClick={cancel.ask} className={ROW_BUTTON}>Cancel</button>
    </li>
  );
}

/** What an agent or a conversation asked for and nobody has started yet. Nothing when nothing waits, or none of it is for this reader. */
export function ControlsQueue({ callerId, live, className }: { callerId: string; live: boolean; className?: string }) {
  const now = useNow(30_000);
  const waiting = useWaitingDelegations(callerId, live);
  const box = useRef<HTMLDivElement>(null);
  if (waiting.data === undefined) return null;
  const jobs = waiting.data.flatMap((record) => (record.queue === null ? [] : [{ record, place: placeText(record.queue, now) }]));
  return (
    // It stays without jobs, so that the focus has a place when the last button goes away.
    <div ref={box} tabIndex={-1} role="group" aria-label="Waiting work" data-component="queue-controls" className={cn('text-[12px] focus:outline-none', jobs.length > 0 && className)}>
      {jobs.length > 0 && (
        <div className="mx-auto max-w-[760px]">
          {waiting.isError && <p role="status" className="text-muted-foreground">This may have changed. Overdeck cannot be reached.</p>}
          <ul className="max-h-40 overflow-y-auto">
            {jobs.map(({ record, place }) => <WaitingJob key={record.id} record={record} place={place} onCanceled={() => box.current?.focus()} />)}
          </ul>
        </div>
      )}
    </div>
  );
}

const minutes = (count: number): string => (count === 1 ? '1 minute' : `${count} minutes`);

/** The facts about the limit of a target, and where it is kept. Nothing for a role that takes no work. */
export function limitFacts({ kind, hostLabel, load }: DelegationTarget, now: Date): Array<[string, ReactNode]> {
  if (kind === 'bot') return [['Jobs at once', `${hostLabel} keeps the limit of this bot. It is in the settings of the bot there.`]];
  if (!load) return [];
  const { limit, active, waiting, waitingSince, waitMinutes } = load;
  const line = waiting === 0 ? '' : `, ${waiting} waiting, the first since ${clock(waitingSince!, now)}`;
  return [
    ['Jobs at once', (
      <>
        {limit === null ? 'No limit' : `${limit} at most`}. {active} at work{line}.
        <span className="block text-muted-foreground">{kind === 'a2a' ? 'This Overdeck keeps to it before it sends anything. Other computers that use this agent are not counted.' : 'This computer keeps to it, also for work from linked computers.'}</span>
      </>
    )],
    ['Longest wait', `${minutes(waitMinutes)}. Then a job ends, and nothing is started.`],
  ];
}

const draftOf = ({ isSet, limit, waitMinutes }: TargetLoad) => ({ limit: isSet ? String(limit) : '', wait: String(waitMinutes) });

/** What the reader typed stays until they save it or let it go, also when somebody else was faster. */
export function EditLimit({ target, load, onClose }: { target: DelegationTarget; load: TargetLoad; onClose: () => void }) {
  const queryClient = useQueryClient();
  const list = useTargets();
  const [base, setBase] = useState(load);
  const [draft, setDraft] = useState(() => draftOf(load));
  const [isConflict, setIsConflict] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const save = useMutation({
    networkMode: 'always',
    mutationFn: () => setLimit({ id: target.id, revision: base.revision, limit: draft.limit === '' ? null : Number(draft.limit), waitMinutes: Number(draft.wait) }),
    onSuccess: () => {
      toast.success('Saved.');
      void queryClient.invalidateQueries({ queryKey: [TARGETS_KEY] });
      onClose();
    },
    onError: async (error) => {
      if (!(error instanceof TagsError) || error.code !== 'stale-revision') return;
      // Only what the reader can see here is saved over.
      const now = (await list.refetch()).data?.targets.find(({ id }) => id === target.id)?.load;
      if (now) setBase(now);
      setIsConflict(true);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setIsConflict(false);
    save.mutate();
  };
  const standard = base.standard === null ? 'No limit' : String(base.standard);
  const problem = isConflict
    ? `Somebody changed this since you opened it. It is now ${base.limit ?? 'without a limit'}, and ${minutes(base.waitMinutes)} at most. What you typed is still here.`
    : save.isError && !(save.error instanceof TagsError && save.error.code === 'stale-revision') ? save.error.message : null;
  return (
    <form onSubmit={submit} aria-label={`Limit of ${target.name}`} className="grid max-w-[460px] gap-2 text-[12px]">
      <div className="grid grid-cols-2 items-end gap-3">
        <label className="grid gap-0.5 text-muted-foreground">
          Jobs at once
          <input ref={first} type="number" inputMode="numeric" min={1} max={100} step={1} placeholder={standard} value={draft.limit} onChange={(event) => setDraft({ ...draft, limit: event.target.value })} className={FIELD} />
        </label>
        <label className="grid gap-0.5 text-muted-foreground">
          Longest wait, in minutes
          <input type="number" inputMode="numeric" min={1} max={1440} step={1} required value={draft.wait} onChange={(event) => setDraft({ ...draft, wait: event.target.value })} className={FIELD} />
        </label>
      </div>
      <p className="text-muted-foreground">Leave the first one empty for the standard: {base.standard === null ? 'no limit' : standard}. What runs now goes on, also above a lower number.</p>
      {problem !== null && <p role="alert" className="text-destructive-foreground">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} className={TALL}>{isConflict ? 'Save mine over it' : 'Save'}</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

export function LimitHistory({ target, load }: { target: DelegationTarget; load: TargetLoad }) {
  const now = useNow(30_000);
  const history = useLimitHistory(target.id, load.revision);
  if (history.data === undefined) return <p className="text-muted-foreground">{history.isError ? 'The history of the limit could not be loaded. Close it and open it again.' : 'Loading…'}</p>;
  if (history.data.changes.length === 0) return null;
  return (
    <ol aria-label={`Limits of ${target.name}`} className="mt-1 grid gap-1">
      {history.data.changes.map(({ at, revision, author, limit, waitMinutes }) => (
        <li key={revision} className="[overflow-wrap:anywhere]">
          {limit === null ? 'the standard limit' : `${limit} at once`}, {minutes(waitMinutes)} at most <span className="text-muted-foreground">{author}, <time dateTime={at} title={new Date(at).toLocaleString()}>{formatRelativeTime(at, now)}</time></span>
        </li>
      ))}
    </ol>
  );
}
