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
  if (session.lastError) return `failed: ${session.lastError}`;
  if (session.queued) return 'busy — moves when idle';
  if (session.busy) return 'busy';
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

/**
 * PAN-6360: the banner is passive. Each session moves the next time it is
 * used (a composer send, a `pan tell`, a resume, or a refusal). "Move now"
 * moves one row and "Move all now" is a secondary action.
 */
function bannerText(count: number): string {
  return count === 1
    ? '1 session is on the old account. It moves the next time it is used.'
    : `${count} sessions are on the old account. Each moves the next time it is used.`;
}

export function ClaudeAccountBanner() {
  /** `'all'`, one row's key, or null when no move is running. */
  const [moving, setMoving] = useState<string | null>(null);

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

  const move = async (key: string | null) => {
    // No try/finally: the React Compiler cannot lower a TryStatement with a
    // finally clause, so moving/refetch run unconditionally after try/catch instead.
    setMoving(key ?? 'all');
    try {
      const res = await fetch('/api/plan-usage/accounts/move-stranded', key === null
        ? { method: 'POST' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: [key] }) });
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
    setMoving(null);
    await refetch();
  };

  const count = sessions.length;

  return (
    <div className="bg-warning/8 border-b border-warning/32 shrink-0" data-component="claude-account-banner">
      <div className="px-4 py-3 flex items-center gap-3 flex-wrap">
        <AlertTriangle className="w-5 h-5 text-warning-foreground shrink-0" />
        <p className="text-sm font-medium text-warning-foreground flex-1 min-w-0">
          {bannerText(count)}
        </p>
        <button
          onClick={() => void move(null)}
          disabled={moving !== null}
          className="px-1 py-1.5 text-xs text-warning-foreground opacity-80 underline underline-offset-2 hover:opacity-100 shrink-0 disabled:opacity-50 flex items-center gap-1.5"
        >
          {moving === 'all' && <Loader2 className="w-3 h-3 animate-spin" />}
          {moving === 'all' ? 'Moving…' : 'Move all now'}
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
                <button
                  onClick={() => void move(session.key)}
                  disabled={moving !== null}
                  className="ml-2 text-xs underline underline-offset-2 opacity-80 hover:opacity-100 disabled:opacity-50"
                >
                  {moving === session.key ? 'Moving…' : 'Move now'}
                </button>
              </li>
            );
          })}
        </ul>
      </details>
    </div>
  );
}
