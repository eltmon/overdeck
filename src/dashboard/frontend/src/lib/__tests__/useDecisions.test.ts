import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  BackendRestartRecoverySnapshot,
  DiskAlertSnapshot,
  HarnessAutoUpdateSnapshot,
  UsageLimitHoldEntry,
  ConnectionBreakSnapshot,
  UsageLimitHoldSnapshot,
} from '@overdeck/contracts';
import { useDashboardStore } from '../store';
import { useConnectionState } from '../connectionState';
import { describePendingInput } from '../pendingInput';
import { DISK_ALERT_QUERY_KEY } from '../diskAlert';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from '../harnessAutoUpdate';
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from '../backendRestartRecovery';
import { resumeOfferSummary } from '../resumeOfferSummary';
import { CONNECTION_BREAKS_QUERY_KEY, useConnectionBreaks } from '../useConnectionBreak';
import { formatResetTime, heldSubjectKinds, USAGE_LIMIT_HOLD_QUERY_KEY } from '../usageLimitHold';
import { BUDGET_HOLDS_QUERY_KEY, type BudgetHoldRow } from '../budgetHolds';
import {
  type AgentRequestRow,
  backendRestartDecisions,
  type Decision,
  diskAlertDecisions,
  fetchAgentRequests,
  fetchConversationPendingInput,
  harnessUpdateDecisions,
  isBlockingDecision,
  useDecisions,
  useDecisionsFreshness,
  usageLimitHoldDecisions,
  usePendingAgentRequestDecisions,
  withPendingAgentRequests,
  withPendingPaneChoices,
} from '../useDecisions';
import type { McpSignInApproval } from '../../components/Settings/anywhere/anywhereApi';
import type { ConnectorAccessRequestRow, ConnectorNoticeRow } from '../../components/Settings/anywhere/botsApi';

interface RenderDecisionsOptions {
  /** PAN-4946: who the dashboard sees itself answering to; defaults to this machine's own session. */
  viewerKind?: 'root-session' | 'device' | 'token' | 'internal-token' | 'machine' | null;
  mcpApprovals?: McpSignInApproval[];
  /** PAN-5070: the cached `/api/connectors/notices` rows. */
  connectorNotices?: ConnectorNoticeRow[];
  /** PAN-5686: the cached `/api/connectors/access-requests` rows. */
  connectorAccessRequests?: ConnectorAccessRequestRow[];
  /** PAN-6517: the cached `/api/budgets/holds` rows. */
  budgetHolds?: BudgetHoldRow[];
  /** PAN-4946 review: the raw `['anywhere-status']` body, overriding `viewerKind` — for a malformed/partial status. */
  anywhereStatus?: unknown;
  /** PAN-5093: the cached `/api/disk-alert` snapshot. */
  diskAlert?: DiskAlertSnapshot | null;
  /** PAN-5108: the cached `/api/harness-auto-update` snapshot. */
  harnessAutoUpdate?: HarnessAutoUpdateSnapshot | null;
  /** PAN-5091: the cached `/api/backend-restart-recovery` snapshot. */
  backendRestart?: BackendRestartRecoverySnapshot | null;
  /** PAN-5856: the cached `/api/usage-limit-hold` snapshot. */
  usageLimitHold?: UsageLimitHoldSnapshot | null;
  /** PAN-7895: the cached `/api/anywhere/chat-places` rows. */
  chatPlaces?: unknown[];
  /** PAN-7651: the cached `/api/connection-breaks` snapshot. */
  connectionBreaks?: ConnectionBreakSnapshot | null;
}

function renderDecisions(
  convRows: unknown[] = [],
  agentRequestRows: AgentRequestRow[] = [],
  options: RenderDecisionsOptions = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(['conv-ask-user-question'], convRows);
  queryClient.setQueryData(['fleet-needs-you'], { machines: [], unreachable: [] }); // PAN-4651: no linked machines
  queryClient.setQueryData(['agent-requests'], agentRequestRows); // PAN-4941
  queryClient.setQueryData(['agent-questions'], { questions: [], endedIds: [] }); // PAN-7201
  queryClient.setQueryData(['anywhere-status'], options.anywhereStatus ?? { viewer: { kind: options.viewerKind ?? 'root-session' } }); // PAN-4946
  queryClient.setQueryData(['mcp-oauth-approvals'], options.mcpApprovals ?? []); // PAN-4946
  queryClient.setQueryData(['anywhere-connector-notices'], options.connectorNotices ?? []); // PAN-5070
  queryClient.setQueryData(['anywhere-chat-places'], options.chatPlaces ?? []); // PAN-7895
  queryClient.setQueryData(['anywhere-connector-access-requests'], options.connectorAccessRequests ?? []); // PAN-5686
  queryClient.setQueryData(DISK_ALERT_QUERY_KEY, options.diskAlert ?? null); // PAN-5093
  queryClient.setQueryData(HARNESS_AUTO_UPDATE_QUERY_KEY, options.harnessAutoUpdate ?? null); // PAN-5108
  queryClient.setQueryData(['github-app'], null); // PAN-6896
  queryClient.setQueryData(BACKEND_RESTART_RECOVERY_QUERY_KEY, options.backendRestart ?? null); // PAN-5091
  queryClient.setQueryData(USAGE_LIMIT_HOLD_QUERY_KEY, options.usageLimitHold ?? null); // PAN-5856
  queryClient.setQueryData(CONNECTION_BREAKS_QUERY_KEY, options.connectionBreaks ?? null); // PAN-7651
  queryClient.setQueryData(BUDGET_HOLDS_QUERY_KEY, options.budgetHolds ?? []); // PAN-6517

  return renderHook(() => useDecisions(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
}

function setDashboardState(
  agentsById: Record<string, Record<string, unknown>>,
  issuesRaw: Array<Record<string, unknown>>,
) {
  useDashboardStore.setState({
    agentsById,
    channelPermissionRequestsById: {},
    issuesRaw,
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

beforeEach(() => {
  setDashboardState({}, []);
});

describe('useDecisions', () => {
  it('formats an agent issue identifier with its resolved issue title', () => {
    setDashboardState(
      {
        'agent-pan-1': {
          id: 'agent-pan-1',
          issueId: 'PAN-1',
          pendingInputKinds: ['askUserQuestion'],
        },
      },
      [{ id: 'PAN-1', title: 'Fix widget' }],
    );

    const { result } = renderDecisions();

    expect(result.current[0]).toMatchObject({
      id: 'agent-pan-1',
      label: 'PAN-1 — Fix widget',
      issueId: 'PAN-1',
      issueTitle: 'Fix widget',
    });
  });

  it('falls back to the issue identifier or agent id when no title resolves', () => {
    setDashboardState(
      {
        'agent-pan-2': {
          id: 'agent-pan-2',
          issueId: 'PAN-2',
          pendingInputKinds: ['askUserQuestion'],
        },
        'agent-unbound': {
          id: 'agent-unbound',
          pendingInputKinds: ['askUserQuestion'],
        },
      },
      [],
    );

    const { result } = renderDecisions();

    expect(result.current.find((decision) => decision.id === 'agent-pan-2')).toMatchObject({
      label: 'PAN-2',
      issueId: 'PAN-2',
    });
    expect(result.current.find((decision) => decision.id === 'agent-unbound')).toMatchObject({
      label: 'agent-unbound',
    });
  });
});

describe('useDecisions held kickoff (PAN-4596)', () => {
  const heldRow = { name: 'conv-held', title: 'Bundle', heldKickoff: { since: '2026-10-04T13:19:27.000Z', focus: 'Read the brief' } };

  it('maps a held conversation row to a non-blocking heldKickoff decision', () => {
    const { result } = renderDecisions([heldRow]);

    expect(result.current).toHaveLength(1);
    expect(result.current[0]).toMatchObject({
      id: 'conv-held',
      source: 'conversation',
      label: 'Bundle',
      kinds: ['heldKickoff'],
      blocking: false,
      since: '2026-10-04T13:19:27.000Z',
      heldKickoffFocus: 'Read the brief',
    });
  });

  it('keeps the other kind of a row that is also held', () => {
    const { result } = renderDecisions([{
      ...heldRow,
      pendingPermission: {
        signature: 'sig', answerable: true, agentLabel: 'Main agent', agentKey: null, toolName: 'Bash',
        header: null, clipped: false, detailLines: [], since: '2026-10-05T00:00:00.000Z',
      },
    }]);

    expect(result.current[0]?.kinds).toEqual(['permissionRequest', 'heldKickoff']);
    expect(result.current[0]?.blocking).toBe(true);
  });
});

describe('useDecisions secret requests (PAN-4941)', () => {
  const secretRow: AgentRequestRow = {
    id: '0123456789abcdef0123456789abcdef',
    kind: 'secret',
    agentId: 'agent-pan-1',
    agentKind: 'agent',
    issueId: 'PAN-1',
    label: 'agent-pan-1 · PAN-1',
    name: 'OPENAI_API_KEY',
    prompt: 'The key for the eval run',
    createdAt: '2026-11-04T00:00:00.000Z',
    expiresAt: '2026-11-04T00:10:00.000Z',
  };

  it('maps a secret row to a blocking secretRequest decision keyed by the request id', () => {
    const { result } = renderDecisions([], [secretRow]);
    expect(result.current).toEqual([{
      id: secretRow.id,
      source: 'agent',
      label: 'agent-pan-1 · PAN-1',
      kinds: ['secretRequest'],
      since: '2026-11-04T00:00:00.000Z',
      blocking: true,
      agentRequest: {
        id: secretRow.id,
        kind: 'secret',
        name: 'OPENAI_API_KEY',
        prompt: 'The key for the eval run',
        url: null,
        agentId: 'agent-pan-1',
        agentKind: 'agent',
        issueId: 'PAN-1',
        expiresAt: '2026-11-04T00:10:00.000Z',
      },
    }]);
  });

  it('PAN-5541: a row with no issueId maps to agentRequest.issueId null', () => {
    const { result } = renderDecisions([], [{ ...secretRow, issueId: undefined }]);
    expect(result.current[0]).toMatchObject({ agentRequest: { issueId: null } });
  });

  it('gives a conversation requester the conversation source', () => {
    const { result } = renderDecisions([], [{ ...secretRow, agentId: 'abc', agentKind: 'conversation', label: 'abc' }]);
    expect(result.current[0]).toMatchObject({ source: 'conversation', label: 'abc', agentRequest: { agentId: 'abc', agentKind: 'conversation' } });
  });

  it('labels the kind "Secret requested"', () => {
    expect(describePendingInput(['secretRequest'])).toBe('Secret requested');
  });

  it('PAN-4942: maps a machine-link row to a blocking machineLink decision with the hint', () => {
    const { result } = renderDecisions([], [{
      ...secretRow,
      kind: 'machine-link',
      name: undefined,
      prompt: undefined,
      hint: 'my desk Mac',
      expiresAt: '2026-11-05T00:00:00.000Z',
    }]);
    expect(result.current).toEqual([{
      id: secretRow.id,
      source: 'agent',
      label: 'agent-pan-1 · PAN-1',
      kinds: ['machineLink'],
      since: '2026-11-04T00:00:00.000Z',
      blocking: true,
      agentRequest: {
        id: secretRow.id,
        kind: 'machine-link',
        hint: 'my desk Mac',
        agentId: 'agent-pan-1',
        agentKind: 'agent',
        issueId: 'PAN-1',
        expiresAt: '2026-11-05T00:00:00.000Z',
      },
    }]);
    expect(describePendingInput(['machineLink'])).toBe('Machine link requested');
  });

  it('PAN-5541: Decision.id is the request id, not the owner id', () => {
    const { result } = renderDecisions([], [{ ...secretRow, agentId: 'abc', agentKind: 'conversation', label: 'abc' }]);
    expect(result.current[0]?.id).toBe(secretRow.id);
    expect(result.current[0]?.id).not.toBe('abc');
  });
});

describe('useDecisions MCP sign-ins (PAN-4946)', () => {
  const approvalRow: McpSignInApproval = {
    id: 'appr-1',
    clientId: 'odc_123',
    clientName: 'Claude Desktop',
    redirectHost: 'localhost',
    requestedLevel: 'operate',
    ingress: null,
    clientIp: '127.0.0.1',
    createdAt: '2026-11-04T00:00:00.000Z',
    expiresAt: '2026-11-04T00:10:00.000Z',
  };

  it('maps a pending approval to a blocking mcpSignIn decision for a root-session viewer, sorted before non-blocking decisions', () => {
    setDashboardState(
      { 'agent-x': { id: 'agent-x', pendingInputKinds: ['exitPlanMode'] } },
      [],
    );

    const { result } = renderDecisions([], [], { viewerKind: 'root-session', mcpApprovals: [approvalRow] });

    expect(result.current).toHaveLength(2);
    expect(result.current[0]).toMatchObject({
      id: 'appr-1',
      source: 'agent',
      label: 'Claude Desktop',
      kinds: ['mcpSignIn'],
      blocking: true,
      mcpSignIn: approvalRow,
    });
    expect(result.current[0]?.mcpSignIn?.clientIp).toBe('127.0.0.1');
  });

  it('maps an open budget hold to a blocking budgetHold decision for a root viewer only (PAN-6517)', () => {
    setDashboardState({}, []);
    const hold: BudgetHoldRow = {
      id: 'h1', issueId: 'DEMO-1', projectKey: 'demo', scope: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted',
      detail: { metric: 'usd', settled: 8, inFlight: 2, limit: 10 }, createdAt: '2026-12-14T12:00:00.000Z',
    };
    const root = renderDecisions([], [], { viewerKind: 'root-session', budgetHolds: [hold] });
    expect(root.result.current).toEqual([expect.objectContaining({
      id: 'budget-hold:h1', issueId: 'DEMO-1', kinds: ['budgetHold'], blocking: true, budgetHold: hold,
    })]);
    expect(describePendingInput(['budgetHold'])).toBe('Budget paused');
    const device = renderDecisions([], [], { viewerKind: 'device', budgetHolds: [hold] });
    expect(device.result.current).toEqual([]);
  });

  it('emits no mcpSignIn decision and makes no request to the approvals route for a device viewer', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // No ['mcp-oauth-approvals'] cache entry: a real session never populates it
    // for a device viewer, since the approvals query is `enabled: false`.
    const { result } = renderDecisions([], [], { viewerKind: 'device' });

    expect(result.current.some((d) => d.kinds.includes('mcpSignIn'))).toBe(false);
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/mcp-oauth/approvals'))).toBe(false);
    fetchSpy.mockRestore();
  });

  it('review fix: drops a cached approval once the viewer is no longer root — enabled:false only stops refetching, not the cached read', () => {
    // Simulates a query client that populated the approvals cache while the
    // viewer was root-session, then the viewer dropped to device within the
    // same lifetime: the cache entry is still there, but it must not surface.
    const { result } = renderDecisions([], [], { viewerKind: 'device', mcpApprovals: [approvalRow] });
    expect(result.current.some((d) => d.kinds.includes('mcpSignIn'))).toBe(false);
  });

  it('review fix: a status body with no viewer field never throws and never surfaces an mcpSignIn row', () => {
    expect(() => renderDecisions([], [], { anywhereStatus: {} })).not.toThrow();
    const { result } = renderDecisions([], [], { anywhereStatus: {}, mcpApprovals: [approvalRow] });
    expect(result.current.some((d) => d.kinds.includes('mcpSignIn'))).toBe(false);
  });

  it('labels the kind "MCP sign-in waiting" and treats it as blocking', () => {
    expect(describePendingInput(['mcpSignIn'])).toBe('MCP sign-in waiting');
    expect(isBlockingDecision(['mcpSignIn'])).toBe(true);
  });
});

describe('isBlockingDecision', () => {
  it('treats a secret request as blocking — the agent is parked in secret_wait', () => {
    expect(isBlockingDecision(['secretRequest'])).toBe(true);
  });

  it('treats a machine-link request as blocking — the agent is parked in link_machine_wait', () => {
    expect(isBlockingDecision(['machineLink'])).toBe(true);
  });

  it('treats a waiting question as blocking — the agent has stopped', () => {
    expect(isBlockingDecision(['askUserQuestion'])).toBe(true);
  });

  it('treats a rate-limit modal as blocking', () => {
    expect(isBlockingDecision(['rateLimit'])).toBe(true);
  });

  /**
   * The case that started this: an interactive agent that ended its turn is
   * stopped dead until the operator replies, even though nothing "failed".
   */
  it('treats a yielded turn as blocking', () => {
    expect(isBlockingDecision(['agentTurnEnded'])).toBe(true);
  });

  it('does not treat a plan review as blocking — work continues around it', () => {
    expect(isBlockingDecision(['exitPlanMode'])).toBe(false);
  });

  /**
   * PAN-3051 — reversed. Under the PTY supervisor the agent is parked on the
   * permission modal in its own pane and cannot run another tool until someone
   * answers it, so it belongs at the top of the list with the other hard stops.
   */
  it('treats a permission request as blocking — the supervisor pane is parked on the modal', () => {
    expect(isBlockingDecision(['permissionRequest'])).toBe(true);
  });

  /**
   * PAN-3233 review fix — a paneQuestion is a terminal prompt with no
   * structured payload; without this the agent sorted into the non-blocking
   * "Waiting" group despite being frozen exactly like an askUserQuestion.
   */
  it('treats a paneQuestion as blocking — the agent is frozen on a terminal prompt', () => {
    expect(isBlockingDecision(['paneQuestion'])).toBe(true);
  });

  it('is blocking when any kind blocks', () => {
    expect(isBlockingDecision(['exitPlanMode', 'askUserQuestion'])).toBe(true);
  });

  it('is not blocking with no kinds', () => {
    expect(isBlockingDecision([])).toBe(false);
  });
});

function diskSnapshot(overrides: Partial<DiskAlertSnapshot> = {}): DiskAlertSnapshot {
  return {
    level: 'warning',
    path: '/home/op/.overdeck',
    availableBytes: 4.1 * 1024 ** 3,
    totalBytes: 100 * 1024 ** 3,
    warningBytes: 5 * 1024 ** 3,
    criticalBytes: 2 * 1024 ** 3,
    since: '2026-11-06T17:00:00.000Z',
    checkedAt: '2026-11-06T17:00:30.000Z',
    measuring: false,
    holders: null,
    ...overrides,
  };
}

describe('diskAlertDecisions (PAN-5093)', () => {
  it('returns no decision for null or level ok', () => {
    expect(diskAlertDecisions(null)).toEqual([]);
    expect(diskAlertDecisions(diskSnapshot({ level: 'ok' }))).toEqual([]);
  });

  it('returns one non-blocking diskLow decision at warning', () => {
    const [decision] = diskAlertDecisions(diskSnapshot({ level: 'warning' }));
    expect(decision).toMatchObject({ id: 'disk-alert', kinds: ['diskLow'], blocking: false });
  });

  it('returns one blocking diskCritical decision at critical', () => {
    const [decision] = diskAlertDecisions(diskSnapshot({ level: 'critical' }));
    expect(decision).toMatchObject({ id: 'disk-alert', kinds: ['diskCritical'], blocking: true });
  });
});

function harnessSnapshot(failures: HarnessAutoUpdateSnapshot['failures']): HarnessAutoUpdateSnapshot {
  return {
    enabled: true,
    running: false,
    lastRunAt: '2026-11-10T12:02:00.000Z',
    nextRunAt: '2026-11-11T12:02:00.000Z',
    failures,
    failedUpdates: failures,
  };
}

const CLAUDE_FAILURE = {
  binary: 'claude',
  label: 'Claude Code',
  error: 'npm ERR! code E404',
  cause: 'other' as const,
  blocksModel: null,
  command: 'npm install -g --prefix /p @anthropic-ai/claude-code@latest',
  failedAt: '2026-11-10T12:01:00.000Z',
};
const CODEX_FAILURE = { ...CLAUDE_FAILURE, binary: 'codex', label: 'Codex CLI', command: 'npm install -g --prefix /p @openai/codex@latest' };

describe('harnessUpdateDecisions (PAN-5108)', () => {
  it('returns no decision for a null snapshot or one without failures', () => {
    expect(harnessUpdateDecisions(null)).toEqual([]);
    expect(harnessUpdateDecisions(harnessSnapshot([]))).toEqual([]);
  });

  it('returns no decision, without throwing, for a response in another shape (e2e catch-all, older peer)', () => {
    expect(harnessUpdateDecisions({} as unknown as HarnessAutoUpdateSnapshot)).toEqual([]);
    expect(harnessUpdateDecisions({ failures: null } as unknown as HarnessAutoUpdateSnapshot)).toEqual([]);
  });

  it('returns one non-blocking decision per failing binary', () => {
    const decisions = harnessUpdateDecisions(harnessSnapshot([CLAUDE_FAILURE, CODEX_FAILURE]));
    expect(decisions.map((d) => d.id)).toEqual(['harness-update:claude', 'harness-update:codex']);
    expect(decisions[0]).toMatchObject({
      label: 'Claude Code update failed',
      kinds: ['harnessUpdateFailed'],
      blocking: false,
      since: CLAUDE_FAILURE.failedAt,
      harnessUpdate: CLAUDE_FAILURE,
    });
    expect(decisions[1]!.blocking).toBe(false);
  });

  it('surfaces the failures from the cached snapshot through useDecisions', () => {
    const { result } = renderDecisions([], [], { harnessAutoUpdate: harnessSnapshot([CLAUDE_FAILURE]) });
    expect(result.current.some((d) => d.kinds.includes('harnessUpdateFailed'))).toBe(true);
  });
});

describe('useDecisions disk alert integration (PAN-5093)', () => {
  it('surfaces the disk alert decision from the cached snapshot', () => {
    const { result } = renderDecisions([], [], { diskAlert: diskSnapshot({ level: 'warning' }) });
    expect(result.current.some((d) => d.kinds.includes('diskLow'))).toBe(true);
  });

  it('keeps the diskLow decision after a rejected refetch (WI-6 critique response)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(['conv-ask-user-question'], []);
    queryClient.setQueryData(['fleet-needs-you'], { machines: [], unreachable: [] });
    queryClient.setQueryData(['agent-questions'], { questions: [], endedIds: [] }); // PAN-7201
    queryClient.setQueryData(['agent-requests'], []);
    queryClient.setQueryData(['anywhere-status'], { viewer: { kind: 'root-session' } });
    queryClient.setQueryData(['mcp-oauth-approvals'], []);
    queryClient.setQueryData(DISK_ALERT_QUERY_KEY, diskSnapshot({ level: 'warning' }));

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    const { result } = renderHook(() => useDecisions(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });

    await queryClient.refetchQueries({ queryKey: DISK_ALERT_QUERY_KEY }).catch(() => {});
    expect(result.current.some((d) => d.kinds.includes('diskLow'))).toBe(true);
    fetchSpy.mockRestore();
  });
});

describe('backendRestartDecisions (PAN-5091)', () => {
  const offer = (overrides: Partial<BackendRestartRecoverySnapshot> = {}): BackendRestartRecoverySnapshot => ({
    lostAt: '2026-11-06T09:13:00.000Z',
    cause: 'backend-restart',
    conversations: [{ name: 'a', title: 'Fernkite deploy' }, { name: 'b', title: null }],
    agents: [],
    run: null,
    ...overrides,
  });

  it('returns no decision for a null snapshot, an empty offer, or another shape', () => {
    expect(backendRestartDecisions(null)).toEqual([]);
    expect(backendRestartDecisions(offer({ lostAt: null, conversations: [] }))).toEqual([]);
    expect(backendRestartDecisions({} as unknown as BackendRestartRecoverySnapshot)).toEqual([]);
  });

  it('returns one non-blocking decision that counts the stopped conversations', () => {
    const [decision, ...rest] = backendRestartDecisions(offer());
    expect(rest).toEqual([]);
    expect(decision).toMatchObject({
      id: 'backend-restart',
      label: '2 sessions stopped when the terminal backend restarted',
      kinds: ['backendRestart'],
      blocking: false,
      since: '2026-11-06T09:13:00.000Z',
    });
    expect(backendRestartDecisions(offer({ conversations: [{ name: 'a', title: null }] }))[0]!.label)
      .toBe('1 session stopped when the terminal backend restarted');
    expect(describePendingInput(['backendRestart'])).toBe('Stopped by a restart or shutdown');
  });

  it('after a shutdown counts conversations and agents as the sessions shutdown stopped (PAN-5342)', () => {
    const agents = [{ id: 'agent-pan-7', issueId: 'PAN-7', label: 'PAN-7 work agent' }];
    expect(backendRestartDecisions(offer({ cause: 'shutdown', agents }))[0]!.label).toBe('Resume the 3 sessions shutdown stopped');
    expect(backendRestartDecisions(offer({ cause: 'shutdown', conversations: [], agents }))[0]!.label).toBe('Resume the 1 session shutdown stopped');
  });

  it('counts the idle conversations a shutdown stopped apart from the interrupted ones (PAN-6884)', () => {
    const idle = [{ name: 'i', title: null }];
    expect(backendRestartDecisions(offer({ cause: 'shutdown', idle }))[0]!.label).toBe('Resume the 2 sessions shutdown interrupted (1 idle conversation also stopped)');
  });

  it('asks nobody about idle conversations alone or a run that is going, while the top bar still offers them (PAN-7478)', () => {
    const run = { state: 'running' as const, startedAt: '2026-11-06T09:20:00.000Z', finishedAt: null, current: 'b', waitingForPressure: false, results: [] };
    for (const snapshot of [offer({ cause: 'shutdown', conversations: [], idle: [{ name: 'i', title: null }] }), offer({ run }), offer({ lostAt: null, conversations: [], run })]) {
      expect(backendRestartDecisions(snapshot)).toEqual([]);
      expect(resumeOfferSummary(snapshot)).not.toBeNull();
    }
    // What a run left behind waits for the operator again.
    expect(backendRestartDecisions(offer({ run: { ...run, state: 'done', current: null } }))).toHaveLength(1);
  });

  it('labels an unclean restart and counts its agents (PAN-5803)', () => {
    const agents = [{ id: 'agent-pan-7', issueId: 'PAN-7', label: 'PAN-7 work agent' }];
    expect(backendRestartDecisions(offer({ cause: 'reboot', agents }))[0]!.label).toBe('3 sessions stopped by an unclean restart');
    expect(backendRestartDecisions(offer({ cause: 'backend-restart', agents }))[0]!.label).toBe('3 sessions stopped when the terminal backend restarted');
  });

  it('reaches useDecisions from the cached snapshot', () => {
    const { result } = renderDecisions([], [], { backendRestart: offer() });
    expect(result.current.filter((d) => d.backendRestart).map((d) => d.id)).toEqual(['backend-restart']);
  });
});

describe('fetchAgentRequests (PAN-5541 D12)', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('rejects on an HTTP 500 response', async () => {
    global.fetch = vi.fn(async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    await expect(fetchAgentRequests()).rejects.toThrow();
  });

  it('rejects when the 200 body has no requests array', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch;
    await expect(fetchAgentRequests()).rejects.toThrow();
  });
});

describe('fetchConversationPendingInput (PAN-6220 FR-1)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects on a 503', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(fetchConversationPendingInput()).rejects.toThrow(/503/);
  });

  it('rejects when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    await expect(fetchConversationPendingInput()).rejects.toThrow();
  });

  it('rejects on a 200 body that is not an array', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ x: 1 }), { status: 200 })));
    await expect(fetchConversationPendingInput()).rejects.toThrow(/malformed/);
  });

  it('resolves the rows of a 200 array body', async () => {
    const rows = [{ name: 'conv-a', kind: 'ask-user-question' }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(rows), { status: 200 })));
    await expect(fetchConversationPendingInput()).resolves.toEqual(rows);
  });
});

describe('useDecisionsFreshness (PAN-6220 FR-2)', () => {
  const FEED_KEY = ['conv-ask-user-question'];
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
  const feedState = () => queryClient.getQueryState(FEED_KEY);
  // Unmount each hook before the next test, so a connection-state change there cannot re-render it into a fetch.
  let unmount: (() => void) | undefined;
  const renderFreshness = () => {
    const rendered = renderHook(() => useDecisionsFreshness(), { wrapper });
    unmount = rendered.unmount;
    return rendered;
  };

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useConnectionState.setState({ liveSnapshot: false, streamLive: false, serverReachable: true, restarting: false, sessionAuthFailed: false });
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    queryClient.clear();
    useConnectionState.setState({ liveSnapshot: false, streamLive: false });
    vi.unstubAllGlobals();
  });

  it('is not loaded before the live snapshot applies, even with rows', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ name: 'conv-a' }]), { status: 200 })));
    const { result } = renderFreshness();
    await waitFor(() => expect(result.current.conversationsAt).toBeGreaterThan(0));
    expect(result.current.loaded).toBe(false);
    expect(result.current.live).toBe(false);
  });

  it('is not loaded before the feed succeeds, even with a live snapshot', async () => {
    useConnectionState.getState().setStreamLive(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    const { result } = renderFreshness();
    await waitFor(() => expect(feedState()?.status).toBe('error'));
    expect(result.current.loaded).toBe(false);
    expect(result.current.conversationsAt).toBe(0);
    expect(result.current.live).toBe(true);
  });

  it("is loaded with a live snapshot and one successful fetch, and conversationsAt is that fetch's dataUpdatedAt", async () => {
    useConnectionState.getState().setStreamLive(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    const { result } = renderFreshness();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.conversationsAt).toBe(feedState()?.dataUpdatedAt);
    expect(result.current.conversationsAt).toBeGreaterThan(0);
  });

  it('a failed refetch keeps conversationsAt at the last success', async () => {
    useConnectionState.getState().setStreamLive(true);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderFreshness();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const firstSuccessAt = result.current.conversationsAt;

    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    act(() => result.current.refresh());
    await waitFor(() => expect(feedState()?.status).toBe('error'));
    expect(result.current.conversationsAt).toBe(firstSuccessAt);
    expect(result.current.loaded).toBe(true);
  });
});

describe('usePendingAgentRequestDecisions (PAN-5541 NFR-2)', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('shares one fetch of /api/agent-requests with useDecisions via the common query key', async () => {
    // PAN-6220: answer each feed with its own shape, so a refetch of a seeded
    // feed (pending-input, disk-alert) cannot parse `{ requests: [] }` as rows.
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/agent-requests')) return new Response(JSON.stringify({ requests: [] }), { status: 200 });
      if (String(url).includes('/api/conversations/pending-input')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response('', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['conv-ask-user-question'], []);
    queryClient.setQueryData(['fleet-needs-you'], { machines: [], unreachable: [] });
    queryClient.setQueryData(['agent-questions'], { questions: [], endedIds: [] }); // PAN-7201
    queryClient.setQueryData(['anywhere-status'], { viewer: { kind: 'root-session' } });
    queryClient.setQueryData(['mcp-oauth-approvals'], []);
    queryClient.setQueryData(['anywhere-connector-notices'], []);
    queryClient.setQueryData(['anywhere-chat-places'], []);
    queryClient.setQueryData(DISK_ALERT_QUERY_KEY, null);
    queryClient.setQueryData(HARNESS_AUTO_UPDATE_QUERY_KEY, null);
    queryClient.setQueryData(BACKEND_RESTART_RECOVERY_QUERY_KEY, null);
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);

    const decisionsHook = renderHook(() => useDecisions(), { wrapper });
    const pendingHook = renderHook(() => usePendingAgentRequestDecisions(), { wrapper });

    await waitFor(() => expect(pendingHook.result.current.isFetched).toBe(true));
    expect(decisionsHook.result.current).toEqual([]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/agent-requests'))).toHaveLength(1);
  });
});

describe('withPendingAgentRequests (PAN-5541 D9)', () => {
  function secretDecision(agentId: string): Decision {
    return {
      id: 'req-1',
      source: 'conversation',
      label: agentId,
      kinds: ['secretRequest'],
      since: '',
      blocking: true,
      agentRequest: { id: 'req-1', kind: 'secret', name: 'OPENAI_API_KEY', prompt: 'p', agentId, agentKind: 'conversation', issueId: null, expiresAt: '' },
    };
  }

  it('folds secretRequest into the owning conversation with pendingInputCount 1 (AC1)', () => {
    const conversations = [{ name: 'alpha' }, { name: 'beta' }];
    const result = withPendingAgentRequests(conversations, [secretDecision('alpha')]);
    expect(result[0]).toEqual({ name: 'alpha', pendingInputKinds: ['secretRequest'], pendingInputCount: 1 });
    expect(result[1]).toBe(conversations[1]);
  });

  it('returns conversations without a request as the same objects (AC2)', () => {
    const conversations = [{ name: 'alpha' }, { name: 'beta' }];
    const result = withPendingAgentRequests(conversations, []);
    expect(result[0]).toBe(conversations[0]);
    expect(result[1]).toBe(conversations[1]);
  });

  it('does not duplicate a kind already present (AC3)', () => {
    const conversations = [{ name: 'alpha', pendingInputKinds: ['secretRequest'] as const, pendingInputCount: 1 }];
    const result = withPendingAgentRequests(conversations, [secretDecision('alpha')]);
    expect(result[0]).toBe(conversations[0]);
  });

  it('folds signInRequest into every conversation of one entry (PAN-7797)', () => {
    const signIn = { id: 'request-1', agentId: 'agent-pan-7', agentKind: 'agent' as const, site: 'Slack', reason: 'r', tabId: 'tab-1' };
    const decision: Decision = {
      id: 'sign-in:PAN-7', source: 'agent', label: 'Sign in to Slack for PAN-7', kinds: ['signInRequest'], since: '', blocking: true,
      agentRequest: {
        id: 'sign-in:PAN-7', kind: 'sign-in', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', expiresAt: '',
        signIns: [signIn, { ...signIn, id: 'request-2', agentId: 'alpha', agentKind: 'conversation' }],
      },
    };
    const conversations = [{ name: 'alpha' }, { name: 'beta' }];
    const result = withPendingAgentRequests(conversations, [decision]);
    expect(result[0]).toEqual({ name: 'alpha', pendingInputKinds: ['signInRequest'], pendingInputCount: 1 });
    expect(result[1]).toBe(conversations[1]);
  });

  it('ignores an agent-owned request (not a conversation owner)', () => {
    const agentDecision: Decision = {
      ...secretDecision('agent-pan-7'),
      agentRequest: { id: 'req-2', kind: 'secret', name: 'K', prompt: 'p', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', expiresAt: '' },
    };
    const conversations = [{ name: 'agent-pan-7' }];
    expect(withPendingAgentRequests(conversations, [agentDecision])[0]).toBe(conversations[0]);
  });
});

// PAN-5681 — a conversation held by Claude Code's usage-limit menu.
const USAGE_LIMIT_HEADLINE = "You've hit your weekly limit · resets Dec 3, 2pm (America/New_York)";
const usageLimitChoice = {
  signature: 'sig-limit',
  title: USAGE_LIMIT_HEADLINE,
  contextLines: [USAGE_LIMIT_HEADLINE, 'What do you want to do?'],
  options: [
    { number: 1, label: 'Stop and wait for limit to reset', recommended: false },
    { number: 2, label: 'Wait here, then continue automatically at Dec 3, 2pm', recommended: false },
    { number: 3, label: 'Switch to usage credits', recommended: false },
  ],
  selectedIndex: 0,
  footerHint: 'Enter to confirm · Esc to cancel',
  confidence: 'high' as const,
  usageLimit: { headline: USAGE_LIMIT_HEADLINE, resetsAt: 'Dec 3, 2pm (America/New_York)' },
};
const resumeGateChoice = { ...usageLimitChoice, signature: 'sig-resume', title: 'This session is 4h old', contextLines: ['This session is 4h old'], usageLimit: undefined };

describe('usage-limit menu in Needs-you (PAN-5681)', () => {
  it('reports a blocking usageLimit decision, labelled as a usage limit', () => {
    const { result } = renderDecisions([{ name: 'conv-flywheel', title: 'Flywheel', pendingPaneChoice: usageLimitChoice }]);
    const decision = result.current.find((d) => d.id === 'conv-flywheel');
    expect(decision).toMatchObject({ kinds: ['usageLimit'], blocking: true, pendingPaneChoice: usageLimitChoice });
    expect(describePendingInput(decision!.kinds)).toBe('Blocked on usage limit — pick an option');
  });

  it('keeps the paneChoice kind for other menus', () => {
    const { result } = renderDecisions([{ name: 'conv-x', pendingPaneChoice: resumeGateChoice }]);
    expect(result.current.find((d) => d.id === 'conv-x')?.kinds).toEqual(['paneChoice']);
  });
});

describe('withPendingPaneChoices (PAN-5681)', () => {
  it('folds the usage-limit menu into the conversation row so it leaves the idle state', () => {
    const conversations = [
      { name: 'conv-flywheel', pendingInputCount: 0, pendingInputKinds: [] as string[] },
      { name: 'conv-other', pendingInputCount: 0, pendingInputKinds: [] as string[] },
    ];
    const result = withPendingPaneChoices(conversations, [
      { name: 'conv-flywheel', pendingPaneChoice: usageLimitChoice },
      { name: 'conv-other', pendingAskUserQuestion: undefined },
    ]);
    expect(result[0]).toMatchObject({ pendingInputKinds: ['usageLimit'], pendingInputCount: 1 });
    expect(result[1]).toBe(conversations[1]);
  });

  it('folds a permission prompt in with the time it began waiting (PAN-7057)', () => {
    const permission = { signature: 's', answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash', header: null, clipped: false,
      inputPreview: null, detailLines: ['ls'], reason: null, options: [], since: '2026-12-21T14:56:09.000Z' };
    const [folded] = withPendingPaneChoices([{ name: 'child', pendingInputCount: 0, pendingInputKinds: [] as string[] }], [{ name: 'child', pendingPermission: permission }]);
    expect(folded).toMatchObject({ pendingInputKinds: ['permissionRequest'], pendingInputCount: 1, approvalWaitingSince: permission.since });
  });

  it('does not double-count a kind the row already reports', () => {
    const row = { name: 'conv-x', pendingInputCount: 1, pendingInputKinds: ['paneChoice'] };
    const [folded] = withPendingPaneChoices([row], [{ name: 'conv-x', pendingPaneChoice: resumeGateChoice }]);
    expect(folded).toBe(row);
  });
});

describe('connector access requests (PAN-5686 FR-12)', () => {
  const requestRow: ConnectorAccessRequestRow = {
    id: 'ab'.repeat(16),
    name: 'desk-bot',
    platform: 'hermes',
    scopes: ['read:state', 'tell'],
    code: '123 456',
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2026-12-01T12:30:00.000Z',
  };

  it('maps one pending request to one blocking connectorRequest decision for a root viewer', () => {
    const { result } = renderDecisions([], [], { viewerKind: 'root-session', connectorAccessRequests: [requestRow] });
    const requests = result.current.filter((d) => d.kinds.includes('connectorRequest'));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      id: `connector-request:${requestRow.id}`,
      kinds: ['connectorRequest'],
      blocking: true,
      since: requestRow.createdAt,
      connectorRequest: requestRow,
    });
  });

  it('emits none for a non-root viewer, even with cached rows', () => {
    const { result } = renderDecisions([], [], { viewerKind: 'device', connectorAccessRequests: [requestRow] });
    expect(result.current.some((d) => d.kinds.includes('connectorRequest'))).toBe(false);
  });

  it('labels the kind "Bot asks to connect" and treats it as blocking', () => {
    expect(describePendingInput(['connectorRequest'])).toBe('Bot asks to connect');
    expect(isBlockingDecision(['connectorRequest'])).toBe(true);
  });
});


describe('usage-limit hold in Needs-you (PAN-5856)', () => {
  const RESET = '2026-12-07T01:00:00.000Z';

  function holdEntry(id: string, overrides: Partial<UsageLimitHoldEntry> = {}): UsageLimitHoldEntry {
    return {
      id,
      kind: 'agent',
      session: id,
      label: id,
      issueId: null,
      role: 'work',
      resumeMode: 'auto',
      window: 'weekly',
      headline: "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
      resetsAt: RESET,
      resetsAtText: 'Dec 6, 8pm (America/New_York)',
      resetSource: 'quota-limits',
      since: '2026-12-02T21:00:00.000Z',
      state: 'blocked',
      lastError: null,
      ...overrides,
    };
  }

  function hold(entries: UsageLimitHoldEntry[], run: UsageLimitHoldSnapshot['run'] = null): UsageLimitHoldSnapshot {
    return { entries, run, autoResumeEnabled: true };
  }

  it('shows nothing without a snapshot, entries or a running run', () => {
    expect(usageLimitHoldDecisions(null)).toEqual([]);
    expect(usageLimitHoldDecisions(hold([]))).toEqual([]);
  });

  it('folds 17 weekly entries with one reset into one blocking decision', () => {
    const entries = Array.from({ length: 17 }, (_, index) => holdEntry(`agent-pan-${index + 1}`, {
      since: `2026-12-02T21:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    const decisions = usageLimitHoldDecisions(hold(entries));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      id: 'usage-limit-hold',
      kinds: ['usageLimit'],
      blocking: true,
      since: '2026-12-02T21:00:00.000Z',
    });
    expect(decisions[0]!.label.startsWith('17 agents stopped on the weekly usage limit, resets ')).toBe(true);
    expect(decisions[0]!.label).toBe(`17 agents stopped on the weekly usage limit, resets ${formatResetTime(RESET)}`);
  });

  it('names a usage limit when the windows differ', () => {
    const label = usageLimitHoldDecisions(hold([holdEntry('a'), holdEntry('b', { window: 'session' })]))[0]!.label;
    expect(label).toBe(`2 agents stopped on a usage limit, resets ${formatResetTime(RESET)}`);
  });

  it('names the session limit and the first of several resets', () => {
    const later = '2026-12-07T05:00:00.000Z';
    const label = usageLimitHoldDecisions(hold([
      holdEntry('a', { window: 'session', resetsAt: later }),
      holdEntry('b', { window: 'session' }),
    ]))[0]!.label;
    expect(label).toBe(`2 agents stopped on the session usage limit, first resets ${formatResetTime(RESET)}`);
  });

  it('says the reset time is unknown when no entry knows it', () => {
    const label = usageLimitHoldDecisions(hold([holdEntry('a', { resetsAt: null, window: 'other' })]))[0]!.label;
    expect(label).toBe('1 agent stopped on a usage limit, reset time unknown');
  });

  it('keeps the decision while a run resumes the last entries', () => {
    const run = {
      trigger: 'operator' as const,
      state: 'running' as const,
      startedAt: '2026-12-02T22:00:00.000Z',
      finishedAt: null,
      current: 'a',
      waitingForPressure: false,
      total: 1,
      results: [],
    };
    expect(usageLimitHoldDecisions(hold([], run))[0]).toMatchObject({
      label: 'Resuming agents after the usage limit',
      since: '2026-12-02T22:00:00.000Z',
    });
  });

  it('keeps only the kinds that carry their own payload for a held session', () => {
    expect(heldSubjectKinds(['usageLimit', 'paneQuestion', 'permissionRequest', 'rateLimit', 'agentTurnEnded'])).toEqual([]);
    expect(heldSubjectKinds(['usageLimit', 'askUserQuestion'])).toEqual(['askUserQuestion']);
  });

  it('shows one hold row and no separate row for a held agent or conversation', () => {
    setDashboardState(
      {
        'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', pendingInputKinds: ['paneQuestion'] },
        'agent-pan-2': { id: 'agent-pan-2', issueId: 'PAN-2', pendingInputKinds: ['askUserQuestion'] },
      },
      [],
    );
    const { result } = renderDecisions(
      [{ name: 'conv-flywheel', title: 'Flywheel', pendingPaneChoice: usageLimitChoice }],
      [],
      {
        usageLimitHold: hold([
          holdEntry('agent-pan-1'),
          holdEntry('conv-flywheel', { kind: 'conversation', session: 'conv-flywheel', role: null }),
        ]),
      },
    );

    expect(result.current.map((d) => d.id).sort()).toEqual(['agent-pan-2', 'usage-limit-hold']);
    expect(result.current.find((d) => d.id === 'usage-limit-hold')?.usageLimitHold?.entries).toHaveLength(2);
  });

  it('shows a session whose connection to Claude keeps breaking, and publishes every break for the rows (PAN-7651)', () => {
    const entry = { session: 'agent-pan-1', id: 'agent-pan-1', kind: 'agent', label: 'PAN-1 work', issueId: 'PAN-1', role: 'work', since: '2026-12-29T12:00:00.000Z', tries: 5, state: 'gave-up', reason: 'tries' } as const;
    const waiting = { ...entry, session: 'agent-pan-2', id: 'agent-pan-2', tries: 0, state: 'continuing', reason: null } as const;
    const { result } = renderDecisions([], [], { connectionBreaks: { entries: [entry, waiting] } });
    expect(result.current.map((d) => d.id)).toEqual(['agent-pan-1']);
    expect(result.current[0]!.pendingQuestionPrompt).toContain('keeps breaking');
    expect(renderHook(() => useConnectionBreaks()).result.current.size).toBe(2);
  });

  it('keeps a held session’s own question as a separate row without its pane menu', () => {
    const { result } = renderDecisions(
      [{
        name: 'conv-x',
        title: 'X',
        pendingPaneChoice: usageLimitChoice,
        pendingAskUserQuestion: { toolUseId: 't1', askedAt: '2026-12-02T21:00:00.000Z', questions: [] },
      }],
      [],
      { usageLimitHold: hold([holdEntry('conv-x', { kind: 'conversation', session: 'conv-conv-x', role: null })]) },
    );
    const row = result.current.find((d) => d.id === 'conv-x');
    expect(row?.kinds).toEqual(['askUserQuestion']);
    expect(row?.pendingPaneChoice).toBeUndefined();
  });
});

describe('people to allow (PAN-7895)', () => {
  const chatPlaces = [{ provider: 'slack', workspaceId: 'T1', place: 'C0WEB', label: '#web', offeredAt: '2026-12-29T12:00:00.000Z' }];
  const shownTo = (viewerKind: 'root-session' | 'device') =>
    renderDecisions([], [], { viewerKind, chatPlaces }).result.current.filter((d) => d.kinds.includes('chatPlace'));

  it('shows a new channel to the root session, and to no paired device', () => {
    expect(shownTo('root-session')).toMatchObject([{ id: 'chat-place:slack:T1:C0WEB', label: 'People to allow', blocking: false }]);
    expect(shownTo('device')).toEqual([]);
  });
});
