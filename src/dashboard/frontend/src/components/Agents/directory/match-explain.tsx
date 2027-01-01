/**
 * Why an agent got a piece of work, or why nobody did (PAN-8208): one line in a conversation and at a worker,
 * the words for the opened delegation in the log, and the operator's exception for one refused job.
 *
 * Every word comes from the record that was written with the decision, so a later change of the tags or the
 * policy changes nothing here. A choice without a required capability never reads like a match. The server
 * leaves out what the reader may not see, and without access the line is not there.
 *
 * The mockup is docs/design/pan-8208-match-explain-mockup.html.
 */
import { useId, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DelegationExceptionView, DelegationLogRecord } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { cn } from '../../../lib/utils';
import { AppLink } from '../../analytics/AppLink';
import Button from '../../primitives/Button';
import { allowDelegation, DELEGATION_LOG_KEY, OUTCOME_TEXT, useNewestDelegation } from './log-data';

/** The line of a conversation goes this long after the work has ended. */
const LINE_MS = 3_600_000;
const FIELD = 'min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';

/** How the target was found, in a few words. */
export function chosenBy({ kind, override, match, write }: DelegationLogRecord['selection']): string {
  if (write) return 'The one that writes at this vendor. Nobody else can get it';
  if (match?.rule === 'by-description') return 'The caller, by its description';
  // The id says nothing to a person, and the target stands above.
  if (match && kind === 'override') return 'Named in the request';
  if (match?.rule) return `Matched on ${match.tags.join(', ')}`;
  if (match && kind === 'matched') return 'Nobody was chosen';
  if (kind === 'override') return `Named in the request${override ? `: ${override.replace(/\b(a2a|machine|harness|model)=/g, '')}` : ''}`;
  return kind === 'matched' ? 'Matched to the capabilities and the load' : 'The configured default';
}

/** The rule and the versions that decided. */
export function ruleOf({ rule, ruleVersion, match, write }: DelegationLogRecord['selection']): string {
  if (write) return `vendor-owner, version ${ruleVersion}`;
  if (!match?.rule) return `${rule}, version ${ruleVersion}`;
  return `${match.rule}, version ${match.ruleVersion}${match.policyVersion > 0 ? `. Fleet policy version ${match.policyVersion}` : ''}`;
}

/** The fleet policy that the work went out with (PAN-8209); null when nothing went out. */
export function policyOf({ policy }: DelegationLogRecord['selection']): string | null {
  if (!policy) return null;
  const version = policy.revision === 0 ? 'The standard one' : `Version ${policy.revision}`;
  return `${version}${policy.route === null ? '' : policy.route === '*' ? ', the route for every kind of work' : `, the route ${policy.route}`}. House rules: ${policy.rules.join(', ')}`;
}

/** One sentence about who got the work and how that was decided. */
export function explain({ outcome, reason, startedAt, target, selection }: DelegationLogRecord): string {
  if (outcome === 'refused') return `Not started: ${reason ?? OUTCOME_TEXT.refused}`;
  if (outcome === 'canceled' && startedAt === null) return 'Not started: it was canceled.';
  const { kind, match, write } = selection;
  const given = `${startedAt === null ? 'Waiting for' : 'Given to'} ${match?.target?.label ?? target.label}`;
  if (write) return `${given}, the one that writes at ${write.vendor} for ${write.account}.`;
  switch (match?.rule) {
    case 'by-description': return `${given}, chosen by its description. No capability was required.`;
    case 'named-target': return `${given}, named in the request. It has ${match.tags.join(', ')}.`;
    case 'operator-exception': return `${given} without ${match.missing.join(', ')}. ${match.exception?.by ?? 'The operator'} allowed it for this job.`;
    case undefined: case null: break;
    default: return `${given}, matched on ${match!.tags.join(', ')}.`;
  }
  return `${given}, ${kind === 'override' ? 'named in the request' : kind === 'matched' ? 'matched to the capabilities and the load' : 'the configured default'}.`;
}

export const delegationHref = (id: string): string => `/agents?view=log&delegation=${encodeURIComponent(id)}`;

/** The newest delegation that somebody asked for, or the one behind a worker. Nothing when there is none, or none for this reader. */
export function ExplainMatch(props: { callerId: string; live: boolean } | { workerId: string }) {
  const now = useNow(30_000);
  const inConversation = 'callerId' in props;
  const { data: record } = useNewestDelegation(inConversation ? { callerId: props.callerId } : { workerId: props.workerId }, inConversation && props.live);
  if (!record || (inConversation && record.endedAt !== null && now.getTime() - Date.parse(record.endedAt) > LINE_MS)) return null;
  const text = explain(record);
  return (
    <div data-component="explain-match" className={cn('text-[12px] text-muted-foreground', inConversation ? 'shrink-0 px-[16px] pt-[4px]' : 'mt-1')}>
      <p className={cn('flex items-center gap-2', inConversation && 'mx-auto max-w-[760px]')}>
        <span title={text} className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{text}</span>
        <AppLink
          href={delegationHref(record.id)}
          aria-label={`Why: ${record.summary}`}
          className="inline-flex shrink-0 items-center text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11 max-sm:justify-center"
        >
          Why
        </AppLink>
      </p>
    </div>
  );
}

/** The operator's word for one refused job. The server decides who may give it. */
export function AllowOne({ id, exception, mayAllow }: { id: string; exception: DelegationExceptionView; mayAllow: boolean }) {
  const [reason, setReason] = useState('');
  const errorId = useId();
  const said = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const allow = useMutation({
    networkMode: 'always',
    mutationFn: () => allowDelegation(id, reason),
    onSuccess: async () => {
      setReason('');
      await queryClient.invalidateQueries({ queryKey: [DELEGATION_LOG_KEY] });
      // The button that was pressed is gone.
      said.current?.focus();
    },
  });
  const { target, missing, state, by, until } = exception;
  if (state === 'used') return null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reason.trim() !== '' && !allow.isPending) allow.mutate();
  };
  return (
    <div ref={said} tabIndex={-1} role="group" aria-label="Allow this one job" className="mt-3 max-w-[560px] text-[12px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
      {state === 'allowed' ? (
        <p role="status">
          {by} allowed this job until {new Date(until!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. It starts when exactly the same request comes again. Reason: {exception.reason}
        </p>
      ) : (
        <>
          {state === 'expired' && <p>{by} allowed this job, and the request did not come again in time.</p>}
          <p>{target} lacks {missing.join(', ')}. {mayAllow ? 'You' : 'The person who runs this Overdeck'} can allow this one job. The agent does not get the capability.</p>
          {mayAllow && (
            <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2">
              <label className="grid min-w-0 flex-1 basis-60 gap-0.5 text-muted-foreground">
                Reason
                <input value={reason} maxLength={300} required aria-describedby={allow.isError ? errorId : undefined} onChange={(event) => setReason(event.target.value)} className={FIELD} />
              </label>
              <Button type="submit" disabled={allow.isPending} className="max-sm:min-h-11">Allow this job</Button>
            </form>
          )}
          {allow.isError && <p id={errorId} role="alert" className="mt-1 text-destructive">{allow.error.message}</p>}
        </>
      )}
    </div>
  );
}
