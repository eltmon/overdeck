/**
 * One run of a playbook as people see it (PAN-8214): its steps in order with who got each one, the evidence that was handed over, the
 * condition that stopped it, and what the operator has to decide. `TracePlaybooks` shows the runs that one agent or conversation asked for,
 * in the conversation and in the Agents Directory. Playbooks on the Agents page shows all (`playbooks-view.tsx`).
 *
 * The server sends a run only to whoever asked for it and to the operator. Only the operator gets the buttons of a decision, and the
 * server checks that again. Evidence is what an agent wrote: text, and a link only to the web.
 *
 * The mockup is docs/design/pan-8214-playbooks-mockup.html.
 */
import { useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PlaybookRun, PlaybookRunStep, PlaybookStepState, PlaybookValue } from '@overdeck/contracts';
import { ChevronRight } from 'lucide-react';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { cn } from '../../../lib/utils';
import { useConfirm } from '../../DialogProvider';
import { AppLink } from '../../analytics/AppLink';
import { IssueAnchor } from '../../issue-link/IssueAnchor';
import Button from '../../primitives/Button';
import { DELEGATION_LOG_KEY } from './log-data';
import { delegationHref } from './match-explain';
import { changeRun, PLAYBOOKS_KEY, isOpen, type RunAction, useRuns } from './playbooks-data';
import { ROW_BUTTON } from './queue-controls';

/** A run that has ended stays this long in a conversation. */
const ENDED_MS = 3_600_000;
const TALL = 'max-sm:min-h-11';
export const LINK = 'text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

/** Of a step of a run, not of an issue. */
const HAS_AGENT = { text: 'With its agent', tone: 'text-state-live' };
const STEP: Record<PlaybookStepState, { text: string; tone: string }> = {
  pending: { text: 'Comes later', tone: 'text-muted-foreground' },
  asking: { text: 'Waits for a decision', tone: 'text-state-needs-you' },
  starting: { text: 'Starting', tone: 'text-state-live' },
  working: HAS_AGENT,
  accepted: { text: 'Accepted', tone: 'text-state-done' },
  stopped: { text: 'Stopped', tone: 'text-state-stuck' },
};

export function runState({ state, steps, stop }: PlaybookRun): { text: string; tone: string } {
  switch (state) {
    case 'waiting': return { text: 'Needs a decision', tone: 'text-state-needs-you' };
    case 'done': return { text: 'Done', tone: 'text-state-done' };
    case 'stopped': return { text: `Stopped at ${stop?.step ?? 'a step'}`, tone: 'text-state-stuck' };
    case 'canceled': return { text: 'Canceled', tone: 'text-muted-foreground' };
    default: {
      const at = steps.findIndex((step) => step.state !== 'accepted');
      return { text: `Step ${at + 1} of ${steps.length}, ${steps[at]?.id ?? ''}`, tone: 'text-state-live' };
    }
  }
}

function Value({ value }: { value: PlaybookValue }) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return String(value);
  return <a href={value} target="_blank" rel="noopener noreferrer" className={LINK}>{value.replace(/^https?:\/\//i, '')}</a>;
}

/** Nothing when nothing was handed over. */
export function Evidence({ step: { evidence } }: { step: PlaybookRunStep }) {
  const entries = Object.entries(evidence);
  if (entries.length === 0) return null;
  return (
    <span data-component="playbook-evidence" className="block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
      {entries.map(([name, value], index) => <span key={name}>{index > 0 && ' · '}{name}: <Value value={value} /></span>)}
    </span>
  );
}

function Step({ step }: { step: PlaybookRunStep }) {
  const { text, tone } = STEP[step.state];
  return (
    <li data-component="playbook-step" data-state={step.state} className="flex items-center gap-3 border-t border-border py-1.5">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {step.id}
        {(step.agent !== null || step.attempt > 1) && (
          <span className="text-[12px] text-muted-foreground"> {[step.agent?.name, step.attempt > 1 ? `try ${step.attempt}` : null].filter(Boolean).join(', ')}</span>
        )}
        {step.delegationId !== null && <> <AppLink href={delegationHref(step.delegationId)} aria-label={`The delegation of ${step.id}`} className={cn(LINK, 'text-[12px]')}>Delegation</AppLink></>}
        <Evidence step={step} />
      </span>
      <span className={cn('shrink-0 text-[12px]', tone)}>{text}</span>
    </li>
  );
}

/** One run: a line, and on request its steps. What the operator has to decide, and why it stopped, show also while it is closed. */
export function RunTrace({ run, mayDecide, opened = false }: { run: PlaybookRun; mayDecide: boolean; opened?: boolean }) {
  const [open, setOpen] = useState(opened);
  const now = useNow(30_000);
  const toggle = useRef<HTMLButtonElement>(null);
  const stepsId = useId();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const act = useMutation({
    networkMode: 'always',
    mutationFn: (action: RunAction) => changeRun(run.id, action),
    onSettled: async () => {
      // The button that was pressed goes away with the state it belonged to.
      toggle.current?.focus();
      await Promise.all([queryClient.invalidateQueries({ queryKey: [PLAYBOOKS_KEY, 'runs'] }), queryClient.invalidateQueries({ queryKey: [DELEGATION_LOG_KEY] })]);
    },
  });
  const askToCancel = async () => {
    if (await confirm({
      title: 'Cancel this run?', message: `${run.playbook.title}\n\nThe agent of this step stops, and no later step starts. What was accepted stays.`,
      confirmLabel: 'Cancel the run', cancelLabel: 'Keep it running', variant: 'destructive',
    })) act.mutate({ kind: 'cancel' });
  };
  const { text, tone } = runState(run);
  const { question, stop, result } = run;
  return (
    <li data-component="playbook-run" data-state={run.state} className="border-t border-border py-2">
      <div className="flex items-center gap-3">
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? stepsId : undefined}
          onClick={() => setOpen(!open)}
          className={cn('flex min-h-8 min-w-0 flex-1 gap-2 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', TALL)}
        >
          <ChevronRight aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="block text-[13px]">{run.playbook.title}</span>
            <span className="block text-[12px] text-muted-foreground">{run.playbook.id}, version {run.playbook.revision} · {formatRelativeTime(run.startedAt, now)}</span>
          </span>
        </button>
        <span role="status" className={cn('max-w-[45%] text-right text-[12px]', tone)}>{text}</span>
      </div>
      <div className="pl-6 [overflow-wrap:anywhere]">
        {question !== null && (
          <div role="group" aria-label={`Decision about ${question.step}`} className="mt-1">
            <p>{question.text}</p>
            {mayDecide ? (
              <div className="my-2 flex flex-wrap gap-2">
                <Button className={TALL} disabled={act.isPending} onClick={() => act.mutate({ kind: 'decide', digest: question.digest, approve: true })}>{question.kind === 'start' ? 'Yes, start it' : 'Yes, go on'}</Button>
                <Button variant="ghost" className={TALL} disabled={act.isPending} onClick={() => act.mutate({ kind: 'decide', digest: question.digest, approve: false })}>No, stop here</Button>
              </div>
            ) : <p className="text-muted-foreground">The person who runs this Overdeck decides, in their own sign-in.</p>}
          </div>
        )}
        {stop !== null && (
          <div className="mt-1">
            {stop.unmet.length === 0 ? <p>{stop.reason}</p> : (
              <><p>{stop.step} did not pass:</p><ul aria-label="Conditions that were not met" className="list-disc pl-5">{stop.unmet.map((one) => <li key={one}>{one}</li>)}</ul></>
            )}
            {run.state === 'stopped' && (run.triesLeft > 0
              ? <button type="button" disabled={act.isPending} onClick={() => act.mutate({ kind: 'retry' })} className={cn(ROW_BUTTON, 'my-2')}>Try {stop.step} again</button>
              : <p className="text-muted-foreground">There are no tries left. Start the playbook again when the cause is gone.</p>)}
          </div>
        )}
        {act.isError && <p role="alert" className="mt-1 text-destructive">{act.error.message}</p>}
        {open && (
          <div id={stepsId} className="mt-1">
            <p className="text-[12px] text-muted-foreground"><IssueAnchor issueId={run.issueId} className={LINK} /> · asked by {run.requestedBy ?? 'the operator'} · playbook from {run.playbook.from}</p>
            <ol aria-label="Steps" className="mt-1">{run.steps.map((step) => <Step key={step.id} step={step} />)}</ol>
            {run.decisions.length > 0 && (
              <ul aria-label="Decisions" className="border-t border-border py-1.5 text-[12px] text-muted-foreground">
                {run.decisions.map(({ at, text: asked, answer }) => <li key={at}>{asked} The operator said {answer}, {formatRelativeTime(at, now)}.</li>)}
              </ul>
            )}
            {run.state === 'done' && (
              <div className="border-t border-border py-1.5">
                <p>{result.title}</p>
                {result.evidence.length > 0 && <ul aria-label="Result">{result.evidence.map(({ name, value }) => <li key={name}>{name}: <Value value={value} /></li>)}</ul>}
                {result.unresolved.length > 0 && <ul aria-label="Known faults" className="text-muted-foreground">{result.unresolved.map((one) => <li key={one}>{one}</li>)}</ul>}
              </div>
            )}
            {isOpen(run) && <button type="button" disabled={act.isPending} onClick={() => void askToCancel()} className={cn(ROW_BUTTON, 'my-1')}>Cancel the run</button>}
          </div>
        )}
      </div>
    </li>
  );
}

/** The runs that one agent or conversation asked for: what is open, and what ended a short time ago. Nothing when there is none, or none for this reader. */
export function TracePlaybooks({ callerId, issueId, live, className }: { callerId: string; issueId: string | null; live: boolean; className?: string }) {
  const now = useNow(30_000);
  // A run is always work on an issue.
  const runs = useRuns(issueId, live, issueId !== null);
  const mine = runs.data?.runs.filter(({ requestedBy, endedAt }) => requestedBy === callerId && (endedAt === null || now.getTime() - Date.parse(endedAt) < ENDED_MS)) ?? [];
  if (issueId === null || mine.length === 0) return null;
  return (
    <div role="group" aria-label="Playbooks" data-component="playbooks-trace" className={cn('text-[12px]', className)}>
      <div className="mx-auto max-w-[760px]">
        {runs.isError && <p role="status" className="text-muted-foreground">This may have changed. Overdeck cannot be reached.</p>}
        <ul className="max-h-60 overflow-y-auto">{mine.map((run) => <RunTrace key={run.id} run={run} mayDecide={runs.data!.mayDecide} />)}</ul>
      </div>
    </div>
  );
}
