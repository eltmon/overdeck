/** One delegation in the log (PAN-8211): what was asked, how it ended, and on request the rest. */
import { useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import type { DelegationDecision, DelegationLogOutcome, DelegationLogRecord } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { cn } from '../../../lib/utils';
import { useConfirm } from '../../DialogProvider';
import { AppLink } from '../../analytics/AppLink';
import { IssueAnchor } from '../../issue-link/IssueAnchor';
import { Money } from '../../shared/Money';
import { formatTokenCount } from '../../usage/format';
import { SERVED_HREF } from './serve-grants';
import { cancelDelegation, DELEGATION_LOG_KEY, OUTCOME_TEXT, stateOf, stopDelegatedWorker, useLogDetail } from './log-data';
import { AllowOne, chosenBy, policyOf, ruleOf } from './match-explain';

/** History reaches back this far. */
const HISTORY_MS = 168 * 3_600_000;
const LINK = 'text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
const BUTTON = 'min-h-8 shrink-0 rounded-[var(--radius-sm)] border border-border bg-card px-2.5 text-[12px] text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 max-sm:min-h-11';

function duration(ms: number | null): string {
  if (ms === null) return 'Unavailable';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return seconds < 3600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** How the tries before the last one ended. */
function earlier({ attempts, decisions }: DelegationLogRecord): string {
  return decisions.filter(({ kind }) => kind === 'refused' || kind === 'failed').slice(0, attempts - 1)
    .map(({ code, reason }) => reason ?? OUTCOME_TEXT[code as DelegationLogOutcome] ?? code).join('; ');
}

const STEP_TEXT: Partial<Record<string, string>> = {
  'decided approve': 'The operator allowed it', 'decided deny': 'The operator said no', 'decided wait': 'The operator said to wait', 'decided cancel': 'The operator canceled it', 'decided reassign': 'The operator chose another owner',
  'wrote done': 'Done', 'wrote failed': 'Failed', 'wrote unknown': 'Not known whether it counted',
};
const STEP_KIND: Partial<Record<DelegationDecision['kind'], string>> = { asked: 'The operator was asked', granted: 'The owner got the account', refused: 'Refused' };

/** What happened to a change at a vendor with one owner (PAN-8213), oldest first. */
function Chain({ record }: { record: DelegationLogRecord }) {
  const now = useNow(30_000);
  const steps = record.decisions.flatMap(({ at, kind, code, reason }) => {
    const text = STEP_TEXT[`${kind} ${code}`] ?? STEP_KIND[kind];
    return text === undefined ? [] : [{ at, text: reason === null ? text : `${text}: ${reason}` }];
  });
  if (steps.length === 0) return 'Nothing was asked for yet';
  return <ol>{steps.map(({ at, text }, index) => <li key={index}>{text} <span className="text-muted-foreground">{formatRelativeTime(at, now)}</span></li>)}</ol>;
}

function Details({ record, onStop, stopping }: { record: DelegationLogRecord; onStop: () => void; stopping: boolean }) {
  const { usage, selection, workerId, state } = record;
  const now = useNow();
  const detail = useLogDetail(record.id);
  const { match } = selection;
  const passedOver = selection.candidates.filter(({ reason }) => reason !== null).map(({ label, reason }) => `${label}: ${reason}`);
  if (match?.candidatesLeftOut) passedOver.push(`${match.candidatesLeftOut} more`);
  // A worker that asked something waits for the answer. An external agent does not.
  /** A message of an outside caller to a published bot (PAN-8206). No worker is behind it. */
  const isOutside = record.direction === 'received' && record.route === 'a2a';
  /** A step that the owner was asked for in its own chat. No worker is behind it either. */
  const isStep = selection.rule === 'vendor-owner';
  const stoppable = workerId !== null && !isOutside && !isStep && (state === 'running' || (record.outcome === 'needs-input' && record.route !== 'a2a'));
  const inHistory = state === 'running' || now.getTime() - Date.parse(record.endedAt ?? record.startedAt ?? '') < HISTORY_MS;
  const facts: Array<[string, React.ReactNode] | null> = [
    record.issueId === null ? null : ['Issue', <IssueAnchor issueId={record.issueId} className={LINK} />],
    ['Asked by', `${record.caller.label}${record.caller.id === record.caller.label ? '' : ` (${record.caller.id})`}${isOutside ? ', an outside caller' : record.direction === 'received' ? ', from a linked machine' : ''}`],
    ['Chosen by', chosenBy(selection)],
    selection.write ? ['Writes at', `${selection.write.vendor}, account ${selection.write.account}${selection.write.owner ? `, owner ${selection.write.owner.label}` : ''}, revision ${selection.write.revision}`] : null,
    record.route === 'owner' && record.outcome !== 'refused' ? ['Steps', <Chain record={record} />] : null,
    match?.rule && match.reason ? ['Why', match.reason] : null,
    match?.exception ? ['Exception', `${match.exception.by} allowed it: ${match.exception.reason}`] : null,
    ['Rule', ruleOf(selection)],
    policyOf(selection) === null ? null : ['Fleet policy', policyOf(selection)],
    detail.data?.reviewRoute ? ['Asked during', detail.data.reviewRoute] : null,
    passedOver.length === 0 ? null : ['Passed over', passedOver.join('; ')],
    ['Capabilities', record.capabilities.join(', ') || 'None asked for'],
    record.reason === null ? null : ['Reason', record.reason],
    record.attempts === 1 ? null : ['Attempts', `${record.attempts}. Before: ${earlier(record)}`],
    ['Time', duration(record.durationMs)],
    ['Tokens', usage.tokens === null ? 'Unavailable' : `${formatTokenCount(usage.tokens.input + usage.tokens.cacheRead + usage.tokens.cacheWrite)} in, ${formatTokenCount(usage.tokens.output)} out`],
    ['Cost', usage.costUsd === null ? 'Unavailable' : <><Money usd={usage.costUsd} className="text-signal-cost" /> {usage.basis}</>],
    usage.callerModelUsd === null ? null : ['Estimate', <><Money usd={usage.callerModelUsd} className="text-signal-cost" /> for the same tokens on {record.callerModel}</>],
    ['Evidence', isOutside ? <AppLink href={SERVED_HREF} className={LINK}>Who may ask this bot</AppLink>
      : isStep ? <AppLink href="/bots" className={LINK}>Open the bots</AppLink>
      : workerId === null ? 'No worker started'
      : inHistory ? <AppLink href={`/agents?view=history&window=168&entry=${encodeURIComponent(workerId)}`} className={LINK}>Open the worker</AppLink>
        : `${workerId} is too old for History`],
    record.hasText ? ['Task', detail.isError ? 'The task could not be loaded' : detail.data?.text ?? (detail.isPending ? 'Loading…' : 'No longer kept')] : null,
  ];
  return (
    <div className="pb-3">
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
        {facts.flatMap((fact) => fact === null ? [] : [
          <dt key={`${fact[0]}-name`} className="text-muted-foreground">{fact[0]}</dt>,
          <dd key={fact[0]} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{fact[1]}</dd>,
        ])}
      </dl>
      {record.outcome === 'refused' && detail.data?.exception && <AllowOne id={record.id} exception={detail.data.exception} mayAllow={detail.data.mayAllow} />}
      {stoppable && (
        <button type="button" disabled={stopping} onClick={onStop} className={cn(BUTTON, 'mt-3')}>Stop the worker</button>
      )}
    </div>
  );
}

export function LogRow({ record, opened = false }: { record: DelegationLogRecord; opened?: boolean }) {
  const [open, setOpen] = useState(opened);
  // On a narrow page the state and Cancel of a waiting row stand under the task. The row keeps that height when it no
  // longer waits, so that the rows below it stay where they are.
  const [waited, setWaited] = useState(record.state === 'queued');
  if (record.state === 'queued' && !waited) setWaited(true);
  const confirm = useConfirm();
  const toggle = useRef<HTMLButtonElement>(null);
  const now = useNow(30_000);
  const queryClient = useQueryClient();
  const settled = () => {
    // The button that was pressed goes away with the state it belonged to.
    toggle.current?.focus();
    void queryClient.invalidateQueries({ queryKey: [DELEGATION_LOG_KEY] });
  };
  const cancel = useMutation({
    networkMode: 'always',
    mutationFn: () => cancelDelegation(record),
    onSuccess: ({ code, error }) => { if (code === 'canceled') toast.success('Canceled. Nothing was started.'); else toast.error(error ?? 'The delegation changed.'); },
    onError: () => toast.error('The cancellation did not reach Overdeck. The delegation may still start.'),
    onSettled: settled,
  });
  const stop = useMutation({
    networkMode: 'always',
    mutationFn: () => stopDelegatedWorker(record),
    onSuccess: (stopped) => {
      if (stopped) toast.success(record.route === 'a2a' ? 'Overdeck stopped following the external agent.' : 'The worker was stopped.');
      else toast.info('It had ended before.');
    },
    onError: () => toast.error('The worker could not be stopped.'),
    onSettled: settled,
  });
  const askToCancel = async () => {
    if (await confirm({
      title: 'Cancel this delegation?', message: `${record.summary}\n\n${record.target.label} will not start it.`,
      confirmLabel: 'Cancel the delegation', cancelLabel: 'Keep it', variant: 'destructive',
    })) cancel.mutate();
  };
  const askToStop = async () => {
    if (await confirm({
      title: 'Stop this worker?', message: `${record.summary}\n\n${record.route === 'a2a' ? 'Overdeck asks the external agent to cancel, and stops following it. The agent may still work on it.'
        : record.route === 'owner' ? 'The owner ends its work on this, and no step that still waits can be allowed. What it changed so far stays.' : 'The worker ends now, and its work so far stays.'}`,
      confirmLabel: 'Stop the worker', cancelLabel: 'Keep it running', variant: 'destructive',
    })) stop.mutate();
  };
  const { text, tone } = stateOf(record);
  const detailsId = useId();
  return (
    <li data-component="delegation-row" data-state={record.state} className="border-t border-border">
      <div className={cn('flex py-2 @2xl:flex-row @2xl:items-center @2xl:gap-3', waited ? 'flex-col' : 'items-center gap-3')}>
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => setOpen(!open)}
          className="flex min-h-8 min-w-0 flex-1 gap-2 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11"
        >
          <ChevronRight aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="min-w-0">
            <span className="block text-[13px] [overflow-wrap:anywhere]">{record.summary}</span>
            <span className="block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
              {record.caller.label} → {record.target.label} · {formatRelativeTime(record.requestedAt, now)}
            </span>
          </span>
        </button>
        {/* As wide with Cancel as without it, so that the task never wraps anew. */}
        <div className={cn('flex shrink-0 items-center gap-3 @2xl:min-h-0 @2xl:w-[240px] @2xl:justify-end @2xl:pl-0', waited ? 'min-h-8 justify-between pl-6 max-sm:min-h-11' : 'max-w-[40%] justify-end @2xl:max-w-none')}>
          <span data-component="delegation-state" className={cn('text-[12px] @2xl:text-right', !waited && 'text-right', tone)}>{text}</span>
          {record.state === 'queued' && (
            <button type="button" aria-label={`Cancel: ${record.summary}`} disabled={cancel.isPending} onClick={() => void askToCancel()} className={BUTTON}>Cancel</button>
          )}
        </div>
      </div>
      {open && <div id={detailsId} className="pl-6"><Details record={record} onStop={() => void askToStop()} stopping={stop.isPending} /></div>}
    </li>
  );
}
