/** One delegation in the log (PAN-8211): what was asked, how it ended, and on request the rest. */
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DelegationLogOutcome, DelegationLogRecord } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { cn } from '../../../lib/utils';
import { AppLink } from '../../analytics/AppLink';
import { IssueAnchor } from '../../issue-link/IssueAnchor';
import { Money } from '../../shared/Money';
import { formatTokenCount } from '../../usage/format';
import { cancelDelegation, DELEGATION_LOG_KEY, OUTCOME_TEXT, stateOf, stopDelegatedWorker, useLogText } from './log-data';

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

function chosenBy({ kind, override }: DelegationLogRecord['selection']): string {
  if (kind === 'override') return `The caller named it${override ? `: ${override}` : ''}`;
  return kind === 'matched' ? 'Matched to the capabilities and the load' : 'The configured default';
}

/** How the tries before the last one ended. */
function earlier({ attempts, decisions }: DelegationLogRecord): string {
  return decisions.filter(({ kind }) => kind === 'refused' || kind === 'failed').slice(0, attempts - 1)
    .map(({ code, reason }) => reason ?? OUTCOME_TEXT[code as DelegationLogOutcome] ?? code).join('; ');
}

function Details({ record, onStop, stopping }: { record: DelegationLogRecord; onStop: () => void; stopping: boolean }) {
  const { usage, selection, workerId, state } = record;
  const now = useNow();
  const text = useLogText(record.id, record.hasText);
  const passedOver = selection.candidates.filter(({ reason }) => reason !== null);
  // A worker that asked something waits for the answer. An external agent does not.
  const stoppable = workerId !== null && (state === 'running' || (record.outcome === 'needs-input' && record.route !== 'a2a'));
  const inHistory = state === 'running' || now.getTime() - Date.parse(record.startedAt ?? '') < HISTORY_MS;
  const facts: Array<[string, React.ReactNode] | null> = [
    record.issueId === null ? null : ['Issue', <IssueAnchor issueId={record.issueId} className={LINK} />],
    ['Asked by', `${record.caller.label}${record.caller.id === record.caller.label ? '' : ` (${record.caller.id})`}${record.direction === 'received' ? ', from a linked machine' : ''}`],
    ['Chosen by', `${chosenBy(selection)} (rule ${selection.rule}, version ${selection.ruleVersion})`],
    passedOver.length === 0 ? null : ['Passed over', passedOver.map(({ label, reason }) => `${label}: ${reason}`).join('; ')],
    ['Capabilities', record.capabilities.join(', ') || 'None asked for'],
    record.reason === null ? null : ['Reason', record.reason],
    record.attempts === 1 ? null : ['Attempts', `${record.attempts}. Before: ${earlier(record)}`],
    ['Time', duration(record.durationMs)],
    ['Tokens', usage.tokens === null ? 'Unavailable' : `${formatTokenCount(usage.tokens.input + usage.tokens.cacheRead + usage.tokens.cacheWrite)} in, ${formatTokenCount(usage.tokens.output)} out`],
    ['Cost', usage.costUsd === null ? 'Unavailable' : <><Money usd={usage.costUsd} className="text-signal-cost" /> {usage.basis}</>],
    usage.callerModelUsd === null ? null : ['Estimate', <><Money usd={usage.callerModelUsd} className="text-signal-cost" /> for the same tokens on {record.callerModel}</>],
    ['Evidence', workerId === null ? 'No worker started'
      : inHistory ? <AppLink href={`/agents?view=history&window=168&entry=${encodeURIComponent(workerId)}`} className={LINK}>Open the worker</AppLink>
        : `${workerId} is too old for History`],
    record.hasText ? ['Task', text.isError ? 'The task could not be loaded' : text.data?.text ?? (text.isPending ? 'Loading…' : 'No longer kept')] : null,
  ];
  return (
    <div className="pb-3">
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
        {facts.flatMap((fact) => fact === null ? [] : [
          <dt key={`${fact[0]}-name`} className="text-muted-foreground">{fact[0]}</dt>,
          <dd key={fact[0]} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{fact[1]}</dd>,
        ])}
      </dl>
      {stoppable && (
        <button type="button" disabled={stopping} onClick={onStop} className={cn(BUTTON, 'mt-3')}>Stop the worker</button>
      )}
    </div>
  );
}

export function LogRow({ record, onSaid }: { record: DelegationLogRecord; onSaid: (text: string) => void }) {
  const [open, setOpen] = useState(false);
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
    onSuccess: ({ code, error }) => onSaid(code === 'canceled' ? 'Canceled. Nothing was started.' : error ?? 'The delegation changed.'),
    onError: () => onSaid('The cancellation did not reach Overdeck. The delegation may still start.'),
    onSettled: settled,
  });
  const stop = useMutation({
    networkMode: 'always',
    mutationFn: () => stopDelegatedWorker(record),
    onSuccess: () => onSaid('The worker was stopped.'),
    onError: () => onSaid('The worker could not be stopped.'),
    onSettled: settled,
  });
  const { text, tone } = stateOf(record);
  const detailsId = `delegation-${record.id}`;
  return (
    <li data-component="delegation-row" data-state={record.state} className="border-t border-border">
      <div className="flex items-center gap-3 py-2">
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => setOpen(!open)}
          className="min-h-8 min-w-0 flex-1 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11"
        >
          <span className="block text-[13px] [overflow-wrap:anywhere]">{record.summary}</span>
          <span className="block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
            {record.caller.label} → {record.target.label} · {formatRelativeTime(record.requestedAt, now)}
          </span>
        </button>
        <span data-component="delegation-state" className={cn('text-right text-[12px]', tone)}>{text}</span>
        {record.state === 'queued' && (
          <button type="button" aria-label={`Cancel: ${record.summary}`} disabled={cancel.isPending} onClick={() => cancel.mutate()} className={BUTTON}>Cancel</button>
        )}
      </div>
      {open && <div id={detailsId}><Details record={record} onStop={() => stop.mutate()} stopping={stop.isPending} /></div>}
    </li>
  );
}
