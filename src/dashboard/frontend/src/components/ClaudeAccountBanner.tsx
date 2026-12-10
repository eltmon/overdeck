import { useState, type MouseEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { decisionSubjectPath, navigateToDecisionSubject, type DecisionSubjectTarget } from '../lib/navigateToDecision';
import { openPath } from './home/advanced/homeLinks';
import { TAB_PATHS } from '../App/routes';

/**
 * ClaudeAccountBanner (PAN-6352) — shown while any live Claude Code pane is
 * still on the sign-in Overdeck launched it under, after a later `/login`
 * switched to another account. GET /api/plan-usage/accounts/stranded is the
 * same detection the Move action re-reads before acting; this just surfaces
 * it so the operator does not have to grep transcripts to find it. PAN-6359:
 * each listed row links to its conversation, its issue, or the agent's own
 * conversation.
 */

export type StrandedKind = 'conversation' | 'work' | 'plan' | 'review' | 'test' | 'uat' | 'runner' | 'agent';
export type StrandedReason = 'launched-on-old-account' | 'refused' | 'move-failed';

export interface StrandedSession {
  key: string;
  kind: StrandedKind;
  label: string;
  issueId: string | null;
  conversationId: number | null;
  agentId: string | null;
  reason: StrandedReason;
  busy: boolean;
  lastError: string | null;
  live: boolean;
  queued: boolean;
}

export interface StrandedSessionsStatus {
  signedIn: boolean;
  sessions: StrandedSession[];
  checkedAt: string;
}

export interface MoveStrandedResult {
  moved: string[];
  busy: string[];
  gone: string[];
  failed: { key: string; error: string }[];
}

const POLL_MS = 15_000;

function sessionRowLabel(session: StrandedSession): string {
  const parts = [session.label, session.kind];
  if (session.issueId) parts.push(session.issueId);
  return parts.join(' · ');
}

function sessionRowStatus(session: StrandedSession): string | null {
  if (session.busy) return 'busy — moves when idle';
  if (session.lastError) return `failed: ${session.lastError}`;
  return null;
}

/** Where a row opens (PAN-6359): its conversation, its agent's issue, or the agent's own conversation pane. Null: the Agents page. */
export function strandedSessionTarget(session: StrandedSession): DecisionSubjectTarget | null {
  if (session.kind === 'conversation') {
    return session.conversationId !== null ? { id: String(session.conversationId), source: 'conversation' } : null;
  }
  if (session.issueId) return { id: session.agentId ?? session.key, source: 'agent', issueId: session.issueId };
  if (session.conversationId !== null) return { id: String(session.conversationId), source: 'conversation' };
  return null;
}

export function strandedSessionHref(session: StrandedSession): string {
  const target = strandedSessionTarget(session);
  return (target && decisionSubjectPath(target)) ?? TAB_PATHS.agents;
}

function openStrandedSession(event: MouseEvent<HTMLAnchorElement>, session: StrandedSession): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const target = strandedSessionTarget(session);
  if (target) navigateToDecisionSubject(target);
  else openPath(TAB_PATHS.agents);
}

function moveResultMessage(result: MoveStrandedResult): string {
  const parts: string[] = [];
  if (result.moved.length > 0) parts.push(`moved ${result.moved.length}`);
  if (result.busy.length > 0) parts.push(`${result.busy.length} busy`);
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);
  if (result.gone.length > 0) parts.push(`${result.gone.length} already gone`);
  return parts.length > 0 ? `Account move: ${parts.join(', ')}.` : 'No sessions needed to move.';
}

export function ClaudeAccountBanner() {
  const [moving, setMoving] = useState(false);

  const { data: status, refetch } = useQuery({
    queryKey: ['claude-account-stranded'],
    queryFn: async (): Promise<StrandedSessionsStatus> => {
      const res = await fetch('/api/plan-usage/accounts/stranded');
      if (!res.ok) throw new Error('Failed to check for stranded Claude sessions');
      return res.json();
    },
    refetchInterval: POLL_MS,
  });

  const sessions = status?.sessions ?? [];
  if (sessions.length === 0) return null;

  const moveAll = async () => {
    // No try/finally: the React Compiler cannot lower a TryStatement with a
    // finally clause, so moving/refetch run unconditionally after try/catch instead.
    setMoving(true);
    try {
      const res = await fetch('/api/plan-usage/accounts/move-stranded', { method: 'POST' });
      const body = await res.json().catch(() => ({})) as Partial<MoveStrandedResult> & { error?: string };
      if (res.status === 409) {
        toast.error(body.error ?? 'A move is already running');
      } else if (!res.ok) {
        toast.error(body.error ?? `Could not move stranded sessions (${res.status})`);
      } else {
        toast.success(moveResultMessage(body as MoveStrandedResult));
      }
    } catch {
      toast.error('Could not move stranded sessions');
    }
    setMoving(false);
    await refetch();
  };

  const count = sessions.length;

  return (
    <div className="bg-warning/8 border-b border-warning/32 shrink-0" data-component="claude-account-banner">
      <div className="px-4 py-3 flex items-center gap-3 flex-wrap">
        <AlertTriangle className="w-5 h-5 text-warning-foreground shrink-0" />
        <p className="text-sm font-medium text-warning-foreground flex-1 min-w-0">
          You switched Claude accounts. {count} session{count === 1 ? ' is' : 's are'} still on the old account.
        </p>
        <button
          onClick={() => void moveAll()}
          disabled={moving}
          className="px-3 py-1.5 text-sm font-medium rounded-sm bg-warning/8 border border-warning/32 text-warning-foreground hover:bg-warning/16 shrink-0 disabled:opacity-50 flex items-center gap-1.5"
        >
          {moving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {moving ? 'Moving…' : 'Move all to this account'}
        </button>
      </div>
      <details className="px-4 pb-3 text-sm text-warning-foreground">
        <summary className="cursor-pointer opacity-80 hover:opacity-100 pl-8">Show sessions</summary>
        <ul className="pl-8 pt-2 flex flex-col gap-1">
          {sessions.map((session) => {
            const rowStatus = sessionRowStatus(session);
            return (
              <li key={session.key}>
                <a
                  href={strandedSessionHref(session)}
                  onClick={(event) => openStrandedSession(event, session)}
                  className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                >
                  {sessionRowLabel(session)}
                </a>
                {rowStatus && <span className="opacity-80"> — {rowStatus}</span>}
              </li>
            );
          })}
        </ul>
      </details>
    </div>
  );
}
