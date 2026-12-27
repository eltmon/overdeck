import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { toast } from 'sonner';
import { paneAgentKey } from '@overdeck/contracts';
import { toastStartWarnings } from '../lib/start-warnings';
import { Play, X, AlertTriangle, Loader2, CheckCircle } from 'lucide-react';
import { useDashboardStore, selectAgents, selectIssues } from '../lib/store';
import { Agent, type BackendPane, type DerivedIssueStateName, type StartAgentResponse } from '../types';
import { isCodexBlockedResponse, setPendingCodexSpawn } from '../lib/pending-codex-spawn';
import { recoveryFromBody, useResumeRecovery } from '../lib/resumeRecovery';
import { AgentPillPopoverRow, describeAgentStop, relativeTime } from './AgentPillPopoverRow';
import { useSharedTick } from '../lib/useSharedTick';

interface RestartResult {
  issueId: string;
  success: boolean;
  error?: string;
}

// PAN-3917: a stopped agent is a backend pane the terminal backend reports as
// `exited`. A specialist pane on an issue that already landed is finished, not
// waiting for the operator, so it never counts as stopped.
const SPECIALIST_PANE_ROLES = new Set<BackendPane['role']>(['plan', 'review', 'test', 'uat']);
const SETTLED_ISSUE_STATES = new Set<DerivedIssueStateName>(['merged', 'closed']);

/**
 * The stopped-agents list, results summary and Restart-all button. The pill's
 * popover and the health-popover section both render this, so they cannot drift.
 */
function StoppedAgentsList({
  stoppedAgents,
  issueTitleById,
  onNavigate,
  results,
  restarting,
  onRestartAll,
  restartTestId,
}: {
  stoppedAgents: Agent[];
  issueTitleById: ReadonlyMap<string, string>;
  onNavigate: () => void;
  results: RestartResult[] | null;
  restarting: boolean;
  onRestartAll: () => void;
  restartTestId: string;
}) {
  const succeededCount = results?.filter((r) => r.success).length ?? 0;
  const failedCount = results?.filter((r) => !r.success).length ?? 0;
  // PAN-6445: the stop times advance on the shared 5 s tick.
  const now = useSharedTick().getTime();
  return (
    <>
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-warning-foreground">
        <AlertTriangle className="h-3.5 w-3.5" />
        {stoppedAgents.length} stopped · panes the backend reports exited
      </div>
      <div className="mb-3 max-h-64 overflow-y-auto">
        {stoppedAgents.map((agent) => {
          const lastActivity = agent.lastActivity ? Date.parse(agent.lastActivity) : 0;
          const startedAt = agent.startedAt ? Date.parse(agent.startedAt) : 0;
          const activityAt = new Date(Math.max(lastActivity, startedAt)).toISOString();
          return (
            <AgentPillPopoverRow
              key={agent.id}
              agent={agent}
              title={agent.issueId ? issueTitleById.get(agent.issueId.toUpperCase()) : undefined}
              contextLine={`${describeAgentStop(agent)} · ${relativeTime(activityAt, now)}`}
              onNavigate={onNavigate}
            />
          );
        })}
      </div>
      {results && (
        <div className="mb-2 text-xs">
          {succeededCount > 0 && <span className="text-success">✓ {succeededCount} restarted</span>}
          {failedCount > 0 && <span className="ml-2 text-destructive">✕ {failedCount} failed</span>}
        </div>
      )}
      <button
        onClick={onRestartAll}
        disabled={restarting}
        className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
        data-testid={restartTestId}
      >
        {restarting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
        {restarting ? 'Restarting…' : 'Restart all'}
      </button>
    </>
  );
}

/**
 * Stopped agents in three shapes: the full-width banner, the top bar's
 * "N stopped" exception chip ('pill'), and the inline block inside the health
 * dot's popover ('section', PAN-5292 E-D11). The pill is always mounted, so it
 * owns the api-error toast; the section never fires it.
 */
export function StoppedAgentsBanner({ variant = 'banner' }: { variant?: 'banner' | 'pill' | 'section' } = {}) {
  // PAN-6445: the banner's "Nm ago" advances on the shared 5 s tick.
  const tick = useSharedTick();
  const agents = useDashboardStore(selectAgents) as unknown as Agent[];
  const issues = useDashboardStore(selectIssues) as Array<Record<string, unknown>>;
  const panesById = useDashboardStore((s) => s.backendPanesById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);

  const issueTitleById = new Map<string, string>();
  for (const issue of issues) {
    const id = typeof issue['identifier'] === 'string' ? (issue['identifier'] as string).toUpperCase() : null;
    const title = typeof issue['title'] === 'string' ? (issue['title'] as string) : null;
    if (id && title) issueTitleById.set(id, title);
  }

  // Show toast when an agent hits an API error (resolution transitions to 'api_error')
  const prevApiErrorAgentsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (variant === 'section') return;
    const currentApiErrorAgents = new Set(
      agents.filter(a => a.resolution === 'api_error').map(a => a.id),
    );
    for (const id of currentApiErrorAgents) {
      if (!prevApiErrorAgentsRef.current.has(id)) {
        const agent = agents.find(a => a.id === id);
        const label = agent?.issueId || id;
        toast.warning(`${label}: API error — auto-retry nudge sent`, { duration: 8000 });
      }
    }
    prevApiErrorAgentsRef.current = currentApiErrorAgents;
  }, [agents, variant]);

  const stoppedAgents = useMemo(() => {
    const agentForPane = (pane: BackendPane): Agent | undefined =>
      agents.find((a) => a.id === paneAgentKey(pane) || a.id === pane.id)
      ?? (pane.role === undefined ? undefined : agents.find((a) => a.issueId?.toUpperCase() === pane.issue?.toUpperCase() && a.role === pane.role));

    // PAN-7454: an exited pane beside a live one is a restart, not a stopped agent.
    const liveAgentIds = new Set(Object.values(panesById).filter((pane) => pane.state !== 'exited').map(paneAgentKey));

    // One row per issue — the backend can leave several exited panes behind.
    const byIssue = new Map<string, Agent>();
    for (const pane of Object.values(panesById)) {
      if (pane.state !== 'exited' || !pane.issue) continue;
      const derivedState = derivedByIssueId[pane.issue]?.state;
      if (SPECIALIST_PANE_ROLES.has(pane.role) && derivedState && SETTLED_ISSUE_STATES.has(derivedState)) continue;
      const agent = agentForPane(pane);
      if (!agent || liveAgentIds.has(agent.id)) continue;
      if (!byIssue.has(pane.issue)) byIssue.set(pane.issue, agent);
    }
    return Array.from(byIssue.values());
  }, [agents, panesById, derivedByIssueId]);
  const [dismissed, setDismissed] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [results, setResults] = useState<RestartResult[] | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const pillRef = useRef<HTMLDivElement>(null);

  // Close the pill popover on outside click.
  useEffect(() => {
    if (!popoverOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!pillRef.current?.contains(e.target as Node)) setPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [popoverOpen]);

  const handleRestartAll = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    setResults(null);

    const restartResults: RestartResult[] = [];
    let handoffOpened = false;

    for (const agent of stoppedAgents) {
      if (!agent.issueId) continue;
      try {
        const requestBody = { issueId: agent.issueId };
        let lastRequestBody: Record<string, unknown> = requestBody;
        let res = await fetch('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(lastRequestBody),
        });
        let data = await res.json().catch(() => ({})) as StartAgentResponse;
        if (res.status === 409 && data.requiresAcknowledgement) {
          const confirmed = window.confirm((data.guardrails?.warnings ?? []).map((warning) => `• ${warning.message}`).join('\n'));
          if (!confirmed) {
            restartResults.push({ issueId: agent.issueId, success: false, error: 'Agent start canceled' });
            continue;
          }
          lastRequestBody = { ...requestBody, guardrailAcknowledged: true };
          res = await fetch('/api/agents', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(lastRequestBody),
          });
          data = await res.json().catch(() => ({})) as StartAgentResponse;
        }
        if (res.ok) {
          toastStartWarnings(data, {
            issueId: agent.issueId,
            acknowledgedMessage: `${agent.issueId}: started after acknowledging system health warnings`,
          });
          restartResults.push({ issueId: agent.issueId, success: true });
        } else {
          if (isCodexBlockedResponse(res, data)) {
            setPendingCodexSpawn(lastRequestBody);
            restartResults.push({ issueId: agent.issueId, success: false, error: data.hint || data.error || 'Codex authentication expired — re-authenticate to continue' });
            continue;
          }
          const recovery = res.status === 409 ? recoveryFromBody(data) : null;
          if (recovery) {
            // A start-block is a choice, not a failure — open the recovery
            // dialog for the first blocked issue and mark blocked rows plainly;
            // the server's CLI-instruction text never reaches the list.
            if (!handoffOpened) {
              useResumeRecovery.getState().openRecovery({ ...recovery, issueId: agent.issueId });
              handoffOpened = true;
            }
            restartResults.push({ issueId: agent.issueId, success: false, error: 'Needs your choice — Resume or Start fresh' });
            continue;
          }
          restartResults.push({ issueId: agent.issueId, success: false, error: data.error || data.hint || res.statusText });
        }
      } catch (error) {
        restartResults.push({
          issueId: agent.issueId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    setResults(restartResults);
    setRestarting(false);
  }, [restarting, stoppedAgents]);

  const handleDismiss = useCallback(() => {
    setDismissed(true);
  }, []);

  const handleReset = useCallback(() => {
    setResults(null);
    setDismissed(false);
  }, []);

  // ── Section variant (PAN-5292 health-dot popover) ────────────────────────
  if (variant === 'section') {
    if (stoppedAgents.length === 0) return null;
    return (
      <section aria-label="Stopped agents" data-testid="stopped-agents-section" className="mt-3 border-t border-border pt-3">
        <div className="eyebrow mb-2">Stopped agents</div>
        <StoppedAgentsList
          stoppedAgents={stoppedAgents}
          issueTitleById={issueTitleById}
          onNavigate={() => {}}
          results={results}
          restarting={restarting}
          onRestartAll={handleRestartAll}
          restartTestId="section-restart-all"
        />
      </section>
    );
  }

  // ── Pill variant (PAN-1591 app bar) ──────────────────────────────────────
  if (variant === 'pill') {
    if (stoppedAgents.length === 0) return null;
    return (
      <div className="relative" ref={pillRef}>
        <button
          type="button"
          onClick={() => setPopoverOpen((o) => !o)}
          aria-expanded={popoverOpen}
          className="chrome-control inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning-foreground transition-colors hover:bg-warning/20"
          data-testid="stopped-agents-pill"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-warning" />
          {stoppedAgents.length} stopped
        </button>
        {popoverOpen && (
          <div
            data-testid="stopped-agents-popover"
            className="absolute right-0 top-full z-50 mt-1.5 w-80 rounded-lg border border-border bg-card p-3 shadow-xl"
          >
            <StoppedAgentsList
              stoppedAgents={stoppedAgents}
              issueTitleById={issueTitleById}
              onNavigate={() => setPopoverOpen(false)}
              results={results}
              restarting={restarting}
              onRestartAll={handleRestartAll}
              restartTestId="pill-restart-all"
            />
          </div>
        )}
      </div>
    );
  }

  if (dismissed || stoppedAgents.length === 0) {
    // Show a subtle "show again" button if dismissed and stopped agents exist
    if (dismissed && stoppedAgents.length > 0) {
      return (
        <div className="bg-card/40 border-b border-border px-4 py-1 flex items-center gap-2 shrink-0" data-testid="stopped-agents-banner">
          <span className="text-xs text-muted-foreground">
            {stoppedAgents.length} agent{stoppedAgents.length > 1 ? 's' : ''} stopped
          </span>
          <button
            onClick={handleReset}
            className="text-xs text-primary hover:text-primary/80 underline"
          >
            Show
          </button>
        </div>
      );
    }
    return null;
  }

  const succeeded = results?.filter((r) => r.success).length ?? 0;
  const failed = results?.filter((r) => !r.success).length ?? 0;

  return (
    <div className="bg-warning/10 border-b border-warning/30 px-3 py-1 flex items-center gap-2 shrink-0" data-testid="stopped-agents-banner">
      <AlertTriangle className="w-3.5 h-3.5 text-warning-foreground shrink-0" />
      <span className="text-warning-foreground text-xs font-semibold">
        {stoppedAgents.length} stopped
      </span>
      <span className="text-warning-foreground/70 text-xs truncate">
        {stoppedAgents.map((a) => a.issueId || a.id).join(', ')}
        {stoppedAgents.some((a) => a.lastActivity) && (
          <span className="ml-1">
            ({Math.max(...stoppedAgents.map((a) =>
              a.lastActivity ? tick.getTime() - new Date(a.lastActivity).getTime() : 0
            )) / 60000 | 0}m ago)
          </span>
        )}
      </span>

      {results && (
        <span className="text-xs ml-1">
          {succeeded > 0 && (
            <span className="text-success inline-flex items-center gap-0.5">
              <CheckCircle className="w-3 h-3" /> {succeeded}
            </span>
          )}
          {failed > 0 && (
            <span className="text-destructive inline-flex items-center gap-0.5 ml-1">
              <X className="w-3 h-3" /> {failed}
            </span>
          )}
        </span>
      )}

      <div className="flex items-center gap-1.5 shrink-0 ml-auto">
        <button
          onClick={handleRestartAll}
          disabled={restarting}
          className="flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
          data-testid="banner-restart-all"
        >
          {restarting ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <Play className="w-3 h-3" />
          )}
          {restarting ? 'Restarting...' : 'Restart All'}
        </button>
        <button
          onClick={handleDismiss}
          disabled={restarting}
          className="text-warning-foreground/60 hover:text-warning-foreground shrink-0 disabled:opacity-50"
          title="Dismiss"
          data-testid="banner-dismiss"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
