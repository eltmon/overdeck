import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { decisionSubjectPath, navigateToDecisionSubject, type DecisionSubjectTarget } from '../lib/navigateToDecision';
import { usePageStatusPolling } from '../lib/pageStatusPush';
import { openPath } from './home/advanced/homeLinks';
import { TAB_PATHS } from '../App/routes';

/**
 * ClaudeAccountBanner (PAN-6352) — shown while any live Claude Code pane is
 * still on the sign-in Overdeck launched it under, after a later `/login`
 * switched to another account. GET /api/plan-usage/accounts/stranded is the
 * same detection the Move action re-reads before acting; this just surfaces
 * it so the operator does not have to grep transcripts to find it. PAN-6359:
 * each listed row links to its conversation, its issue, or the agent's own
 * conversation. PAN-6362: renders as the app bar's `Old account · N`
 * exception chip (`variant="pill"`) and as a section of the health popover
 * (`variant="section"`); both share `StrandedSessionList`.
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

/** Returns true when it navigated in-app (a modifier click lets the browser open a new tab instead). */
function openStrandedSession(event: MouseEvent<HTMLAnchorElement>, session: StrandedSession): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  event.preventDefault();
  const target = strandedSessionTarget(session);
  if (target) navigateToDecisionSubject(target);
  else openPath(TAB_PATHS.agents);
  return true;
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

function useStrandedSessions() {
  /** `'all'`, one row's key, or null when no move is running. */
  const [moving, setMoving] = useState<string | null>(null);

  const { data: status, refetch } = useQuery({
    queryKey: ['claude-account-stranded'],
    queryFn: async (): Promise<StrandedSessionsStatus> => {
      const res = await fetch('/api/plan-usage/accounts/stranded');
      if (!res.ok) throw new Error('Failed to check for stranded Claude sessions');
      return res.json();
    },
    ...usePageStatusPolling('strandedSessions', POLL_MS),
  });

  const sessions = status?.sessions ?? [];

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

  return { sessions, moving, moveAll: () => move(null), moveOne: (key: string) => move(key) };
}

function StrandedSessionList({ sessions, moving, onMoveAll, onMoveOne, onNavigate }: {
  sessions: StrandedSession[];
  moving: string | null;
  onMoveAll: () => void;
  onMoveOne: (key: string) => void;
  onNavigate: () => void;
}) {
  const count = sessions.length;
  return (
    <>
      <p className="mb-2 flex items-start gap-1.5 text-xs font-medium text-warning-foreground">
        <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{bannerText(count)}</span>
      </p>
      <ul className="mb-3 flex max-h-64 flex-col gap-1 overflow-y-auto text-xs">
        {sessions.map((session) => {
          const rowStatus = sessionRowStatus(session);
          return (
            <li key={session.key} className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1">
                <a
                  href={strandedSessionHref(session)}
                  onClick={(event) => { if (openStrandedSession(event, session)) onNavigate(); }}
                  className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                >
                  {sessionRowLabel(session)}
                </a>
                {rowStatus && <span className="text-muted-foreground"> — {rowStatus}</span>}
              </span>
              <button
                type="button"
                onClick={() => onMoveOne(session.key)}
                disabled={moving !== null}
                className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
              >
                {moving === session.key ? 'Moving…' : 'Move now'}
              </button>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        onClick={onMoveAll}
        disabled={moving !== null}
        className="flex w-full items-center justify-center gap-1.5 rounded-md border badge-bg-warning badge-border-warning px-2 py-1.5 text-xs font-medium text-warning-foreground transition-colors hover:border-warning disabled:opacity-50"
      >
        {moving === 'all' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
        {moving === 'all' ? 'Moving…' : 'Move all now'}
      </button>
    </>
  );
}

export function ClaudeAccountBanner({ variant }: { variant: 'pill' | 'section' }) {
  const { sessions, moving, moveAll, moveOne } = useStrandedSessions();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Closes the popover itself when the last session moves while it is open,
  // instead of leaving `open` stale until the next Escape or outside click.
  const [prevSessionCount, setPrevSessionCount] = useState(sessions.length);
  if (sessions.length !== prevSessionCount) {
    setPrevSessionCount(sessions.length);
    if (sessions.length === 0 && open) setOpen(false);
  }

  if (sessions.length === 0) return null;
  const count = sessions.length;
  const list = (onNavigate: () => void) => (
    <StrandedSessionList sessions={sessions} moving={moving} onMoveAll={() => void moveAll()} onMoveOne={(key) => void moveOne(key)} onNavigate={onNavigate} />
  );

  if (variant === 'section') {
    return (
      <section aria-label="Old Claude account" data-testid="claude-account-section" className="mt-3 border-t border-border pt-3">
        <div className="eyebrow mb-2">Old Claude account</div>
        {list(() => {})}
      </section>
    );
  }

  return (
    <div className="relative" ref={wrapperRef}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="claude-account-popover"
        title={`${count} session${count === 1 ? ' is' : 's are'} still on the old Claude account. Click to see them.`}
        className="chrome-control inline-flex items-center gap-1.5 rounded-md border badge-bg-warning badge-border-warning px-2.5 py-1 text-xs font-medium text-warning-foreground transition-colors hover:border-warning"
        data-testid="claude-account-chip"
      >
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        Old account · {count}
      </button>
      {open && (
        <div
          id="claude-account-popover"
          role="dialog"
          aria-label="Sessions on the old Claude account"
          data-testid="claude-account-popover"
          className="absolute right-0 top-full z-50 mt-1.5 w-[min(24rem,calc(100vw-1rem))] rounded-lg border border-border bg-card p-3 shadow-xl"
        >
          {list(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
