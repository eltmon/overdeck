/**
 * ZoneB — agent context strip for the unified Command Deck (PAN-830, pan-11sr).
 *
 * Visible only in agent-selected mode. Shows the focused session's role/type,
 * presence, model, and elapsed duration. Reuses the pan-d53s liveness building
 * blocks (<RoleBadge> + <StatusDot>) so the strip already has gentle
 * motion when something is alive.
 *
 * Subscribes to agentRuntimeById from the store so runtime events
 * (activity_changed, thinking_started, waiting_started) drive motion
 * within 200ms via the centralized motion catalog (PAN-847).
 *
 * Includes <ZoneBActionStrip> for session-scoped actions (stopSession,
 * viewTerminal) so the full canonical action surface is reachable.
 */

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitFork, TriangleAlert, AlertCircle } from 'lucide-react';
import type { SessionNode as SessionNodeType, SessionNodePresence } from '@overdeck/contracts';
import { useLiveFlash } from '../../lib/useLiveFlash';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { useDashboardStore } from '../../lib/store';
import { RoleBadge, type ReviewerRole } from './RoleBadge';
import { StatusDot, type StatusDotStatus } from './StatusDot';
import { ZoneBActionStrip } from './ZoneBActionStrip';
import { RoundCard, type RoundData, type RoundVerdict } from './RoundCard';
import { ToolFlash } from './ToolFlash';
import styles from './styles/command-deck.module.css';

// PAN-1523: branch chip rendered inline on the ZoneB session strip,
// right next to the model name. Same /api/agents/:id/git-info source the
// SessionPanel header and DrawerAgentSession use.
interface AgentGitInfo {
  actualBranch: string | null;
  branchDrifted: boolean;
  workspaceMissing: boolean;
  expectedBranch: string | null;
  workspacePath?: string | null;
}

async function fetchAgentGitInfo(agentId: string): Promise<AgentGitInfo | null> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/git-info`);
  if (!res.ok) return null;
  return res.json();
}

function ZoneBBranchChip({ sessionId }: { sessionId: string }) {
  const { data: gitInfo } = useQuery({
    queryKey: ['agent-git-info', sessionId],
    queryFn: () => fetchAgentGitInfo(sessionId),
    enabled: !!sessionId,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });

  if (!gitInfo) return null;
  if (!gitInfo.actualBranch && !gitInfo.workspaceMissing) return null;

  const drifted = gitInfo.branchDrifted;
  const missing = gitInfo.workspaceMissing;

  return (
    <span
      className={`${styles.terminalBranchBar} ${
        missing
          ? styles.terminalBranchBarMissing
          : drifted
            ? styles.terminalBranchBarDrift
            : ''
      }`}
      title={
        missing
          ? `Workspace missing on disk: ${gitInfo.workspacePath ?? '(unknown path)'}`
          : drifted
            ? `Expected ${gitInfo.expectedBranch ?? '(none)'}, on ${gitInfo.actualBranch ?? '(none)'}`
            : `${gitInfo.workspacePath ?? ''}`
      }
      data-testid="zone-b-branch-chip"
    >
      {missing ? (
        <>
          <AlertCircle size={11} />
          <span className={styles.terminalBranchBarMode}>Worktree missing</span>
        </>
      ) : (
        <>
          {drifted ? <TriangleAlert size={11} /> : <GitFork size={11} />}
          <span className={styles.terminalBranchBarText}>{gitInfo.actualBranch}</span>
        </>
      )}
    </span>
  );
}

interface ZoneBProps {
  session: SessionNodeType;
  issueId?: string;
  onViewTerminal?: () => void;
}

const REVIEWER_ROLES: readonly ReviewerRole[] = [
  'correctness',
  'security',
  'performance',
  'requirements',
  'synthesis',
];

function isReviewerRole(value: string | undefined): value is ReviewerRole {
  return !!value && (REVIEWER_ROLES as readonly string[]).includes(value);
}

function presenceToStatus(presence: SessionNodePresence): StatusDotStatus {
  switch (presence) {
    case 'active': return 'active';
    case 'idle':   return 'idle';
    case 'suspended': return 'idle';
    case 'ended':  return 'ended';
  }
}

function formatDuration(seconds: number | null): string {
  if (!Number.isFinite(seconds ?? NaN) || !seconds || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function mapRoundStatus(status?: string): RoundVerdict {
  switch (status) {
    case 'passed':
    case 'approved':
      return 'passed';
    case 'failed':
    case 'blocked':
      return 'failed';
    case 'running':
    case 'active':
      return 'running';
    default:
      return 'pending';
  }
}

function deriveDotStatus(
  presence: SessionNodePresence,
  runtime?: { activity?: string; thinking?: unknown; waiting?: unknown },
): StatusDotStatus {
  if (runtime?.thinking) return 'thinking';
  if (runtime?.waiting) return 'waiting';
  return presenceToStatus(presence);
}

function isErrorStatus(status: string): boolean {
  return status === 'error' || status === 'failed' || status === 'crashed';
}

export function ZoneB({ session, issueId, onViewTerminal }: ZoneBProps) {
  const { formatCost } = useMoneyFormat();
  const reviewerRole = isReviewerRole(session.role) ? session.role : undefined;
  const label = session.role ? `${session.type}:${session.role}` : session.type;

  // Subscribe to runtime state so motion catalog events drive UI within 200ms (PAN-847)
  const runtime = useDashboardStore((s) => s.agentRuntimeById[session.sessionId]);
  const agentSnapshot = useDashboardStore((s) => s.agentsById[session.sessionId]);
  const outputBuffer = useDashboardStore((s) => s.agentOutputById[session.sessionId]);

  const status = deriveDotStatus(session.presence, runtime);
  const currentTool = runtime?.currentTool ?? session.status;

  // Live flash when session presence or status changes (blocker-8)
  const flashKey = `${session.sessionId}:${session.presence}:${session.status}`;
  const flashClass = useLiveFlash(flashKey, 'anim-row-flash', 600);

  // Error shake when agent enters error state (PAN-847 motion catalog)
  const errorShakeKey = `${session.sessionId}:error:${isErrorStatus(session.status)}`;
  const errorShakeClass = useLiveFlash(errorShakeKey, 'kf-error-shake', 600);

  // Round history mini-cards from roundMetadata (PAN-830 high-1)
  const roundHistory = useMemo(() => {
    if (!session.roundMetadata?.history?.length) return [];
    return session.roundMetadata.history.map((r): RoundData => ({
      round: r.round,
      verdict: mapRoundStatus(r.status),
      findings: typeof r.findings === 'number' ? r.findings : undefined,
      duration: r.durationSec ?? undefined,
      cost: r.cost ?? undefined,
    }));
  }, [session.roundMetadata]);

  const isIdle = session.presence === 'idle' && !runtime?.thinking && !runtime?.waiting;
  const isWaiting = !!runtime?.waiting;
  const isThinking = !!runtime?.thinking;

  // Cost rate: $/hour from agent snapshot cost / duration (PAN-847)
  const costSoFar = agentSnapshot?.costSoFar;
  const costRate = useMemo(() => {
    if (!costSoFar || !session.duration || session.duration <= 0) return undefined;
    return costSoFar / (session.duration / 3600);
  }, [costSoFar, session.duration]);

  // Output buffer: last 3 lines of agent output (PAN-847)
  const recentOutput = useMemo(() => {
    if (!outputBuffer || outputBuffer.length === 0) return [];
    return outputBuffer.slice(-3);
  }, [outputBuffer]);

  return (
    <div
      data-testid="zone-b"
      className={`${flashClass} ${errorShakeClass}`.trim()}
      style={{
        display: 'flex',
        flexDirection: 'column',
        borderBottom: '1px solid var(--border)',
        background: 'color-mix(in srgb, var(--foreground) 3%, transparent)',
        fontSize: 12,
        color: 'var(--foreground)',
      }}
    >
      {/* Main strip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          padding: '6px 12px',
        }}
      >
        <RoleBadge role={session.type} role_={reviewerRole} size="sm" />
        <span style={{ fontWeight: 600 }}>{label}</span>
        <StatusDot status={status} title={`presence: ${session.presence}`} />
        <span style={{ color: 'var(--muted-foreground)' }}>
          {session.model}
        </span>
        <ZoneBBranchChip sessionId={session.sessionId} />
        {/* Phase + tool inline — wired to runtime currentTool for motion catalog (PAN-847) */}
        <ToolFlash currentTool={currentTool} />
        <span style={{ color: 'var(--muted-foreground)', marginLeft: 'auto' }}>
          {formatDuration(session.duration)}
        </span>
        <ZoneBActionStrip session={session} issueId={issueId} onViewTerminal={onViewTerminal} />
      </div>

      {/* Summary line — cost rate + rounds + output preview (PAN-847) */}
      <div
        data-testid="zone-b-summary"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '2px 12px',
          fontSize: 11,
          color: 'var(--muted-foreground)',
          borderTop: '1px dashed var(--border)',
        }}
      >
        {costSoFar !== undefined && costSoFar > 0 && (
          <span title="Cost so far">
            {formatCost(costSoFar)}
            {costRate !== undefined && (
              <span style={{ opacity: 0.7 }}> · {formatCost(costRate)}/h</span>
            )}
          </span>
        )}
        {session.roundMetadata && session.roundMetadata.roundCount > 0 && (
          <span title="Review rounds">
            {session.roundMetadata.roundCount} round{session.roundMetadata.roundCount === 1 ? '' : 's'}
          </span>
        )}
        {recentOutput.length > 0 && (
          <span style={{ fontFamily: 'var(--font-mono, monospace)', opacity: 0.6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 400 }}>
            {recentOutput[recentOutput.length - 1]}
          </span>
        )}
      </div>

      {/* Waiting ribbon (PAN-847 motion catalog) */}
      {isWaiting && (
        <div
          data-testid="zone-b-waiting-ribbon"
          style={{
            padding: '2px 12px',
            fontSize: 11,
            color: 'var(--warning-foreground)',
            background: 'color-mix(in srgb, var(--warning) 8%, transparent)',
            borderTop: '1px dashed var(--border)',
          }}
        >
          {runtime?.waiting?.message ?? 'Agent waiting for permission…'}
        </div>
      )}

      {/* Thinking indicator (PAN-847 motion catalog) */}
      {isThinking && (
        <div
          data-testid="zone-b-thinking-indicator"
          style={{
            padding: '2px 12px',
            fontSize: 11,
            color: 'var(--primary-ink)',
            background: 'color-mix(in srgb, var(--primary) 8%, transparent)',
            borderTop: '1px dashed var(--border)',
          }}
        >
          Thinking…
        </div>
      )}

      {/* Idle warning ribbon (PAN-830 high-1) */}
      {isIdle && (
        <div
          data-testid="zone-b-idle-ribbon"
          style={{
            padding: '2px 12px',
            fontSize: 11,
            color: 'var(--warning-foreground)',
            background: 'color-mix(in srgb, var(--warning) 8%, transparent)',
            borderTop: '1px dashed var(--border)',
          }}
        >
          Session idle — agent waiting for next turn
        </div>
      )}

      {/* Round history mini-cards (PAN-830 high-1) */}
      {roundHistory.length > 0 && (
        <div
          style={{
            display: 'flex',
            gap: 8,
            padding: '6px 12px',
            borderTop: '1px dashed var(--border)',
            overflowX: 'auto',
          }}
        >
          {roundHistory.map((r) => (
            <RoundCard
              key={r.round}
              round={r}
              active={r.round === session.roundMetadata?.latestRound}
            />
          ))}
        </div>
      )}
    </div>
  );
}
