/** Each decision kind as the Activity feed's Needs you section shows it: its own card, or a feed row. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { decisionItem } from '../../test-utils/needsYouItem';
import { NeedsYouSection } from '../activityFeed/NeedsYouSection';
import { connectorNoticeDecisions, type Decision } from '../../lib/useDecisions';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useDashboardStore } from '../../lib/store';
import { isAwaitingInput } from '../../lib/pendingInput';
import { DialogProvider } from '../DialogProvider';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

function renderDecisions(...decisions: Decision[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider><NeedsYouSection items={decisions.map(decisionItem)} dismissed={[]} now={new Date('2026-12-19T12:00:00.000Z')} /></DialogProvider>
    </QueryClientProvider>,
  );
}

const row = (id: string) => screen.getByTestId(`needs-you-row-${id}`);

const agentDecision = {
  id: 'planning-pan-2760',
  source: 'agent' as const,
  label: 'PAN-2760 — Add issue titles',
  issueId: 'PAN-2760',
  issueTitle: 'Add issue titles',
  kinds: ['askUserQuestion'],
  pendingAskUserQuestion: {
    toolUseId: 'toolu_1',
    askedAt: '2026-07-16T01:57:24.055Z',
    questions: [{ question: 'Which approach for crew create?', header: 'Approach', options: [{ label: 'A' }] }],
  },
  since: '2026-07-16T01:57:24.055Z',
  blocking: true,
};

const conversationDecision = {
  id: 'conv-20260716-6155',
  source: 'conversation' as const,
  label: 'Docs domain move',
  issueId: 'PAN-3097',
  issueTitle: 'Add question context',
  kinds: ['askUserQuestion'],
  pendingAskUserQuestion: {
    toolUseId: 'toolu_2',
    askedAt: '2026-07-16T02:00:00.000Z',
    questions: [{ question: 'Mint a Cloudflare token?', header: 'CF access', options: [{ label: 'Yes' }] }],
  },
  since: '2026-07-16T02:00:00.000Z',
  blocking: true,
};

describe('decisions without a card of their own', () => {
  beforeEach(() => {
    useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
  });

  /** Conversations arrive through another door than agents, and were once missing from Needs you. */
  it('lists conversations alongside agents, with the question itself', () => {
    useDashboardStore.setState({ issuesRaw: [{ id: 'PAN-2760', identifier: 'PAN-2760', title: 'Add issue titles' }, { id: conversationDecision.issueId, identifier: conversationDecision.issueId, title: 'Add question context' }] as never });
    renderDecisions(agentDecision, conversationDecision);
    expect(row('planning-pan-2760')).toHaveTextContent('Add issue titles');
    expect(row('planning-pan-2760')).toHaveTextContent('Which approach for crew create?');
    expect(row('conv-20260716-6155')).toHaveTextContent('Docs domain move');
    expect(row('conv-20260716-6155')).toHaveTextContent('Conversation · Add question context');
  });

  it('shows SLA and dangerous chips for a Deft escalation only (PAN-4849)', () => {
    renderDecisions({
      ...agentDecision,
      id: 'agent-pan-1',
      label: 'PAN-1',
      pendingAskUserQuestion: {
        toolUseId: 'deft-escalation:esc-20261102120000-aaaaaa',
        askedAt: '2026-11-02T12:00:00Z',
        questions: [{
          question: 'Run the database migration',
          header: 'cmd_approval',
          context: 'npm run migrate drops the old table.\n\nSLA 1h (due 2026-11-02T13:00:00.000Z)\nDANGEROUS',
          options: [{ label: 'Approve' }],
        }],
      },
    }, conversationDecision);
    expect(row('agent-pan-1')).toHaveTextContent('SLA 1h');
    expect(row('agent-pan-1')).toHaveTextContent('dangerous');
    expect(row('conv-20260716-6155')).not.toHaveTextContent('SLA');
    expect(row('conv-20260716-6155')).not.toHaveTextContent('dangerous');
  });

  it('shows an external-only Deft escalation as a quiet note, not a decision or a waiting agent (PAN-4849 review)', () => {
    const agent = { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', pendingInputCount: 0, pendingInputKinds: [], deftExternalEscalations: 1 };
    const previous = useDashboardStore.getState().agentsById;
    useDashboardStore.setState({ agentsById: { 'agent-pan-1': agent } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    try {
      renderDecisions();
      expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
      expect(screen.getByTestId('deft-external-notes').textContent).toBe('PAN-1 · Deft: waiting on external (1)');
      expect(isAwaitingInput(agent)).toBe(false);
    } finally {
      useDashboardStore.setState({ agentsById: previous } as Parameters<typeof useDashboardStore.setState>[0]);
    }
  });

  it('PAN-4946: an MCP sign-in with an unknown level starts at Read only, with no Answer button', () => {
    renderDecisions({
      id: 'appr-1',
      source: 'agent',
      label: 'Claude Desktop',
      kinds: ['mcpSignIn'],
      since: '2026-11-04T00:00:00.000Z',
      blocking: true,
      mcpSignIn: {
        id: 'appr-1',
        clientId: 'odc_123',
        clientName: 'Claude Desktop',
        redirectHost: 'claude.ai',
        requestedLevel: 'admin',
        ingress: null,
        clientIp: '127.0.0.1',
        createdAt: '2026-11-04T00:00:00.000Z',
        expiresAt: '2026-11-04T00:10:00.000Z',
      },
    });
    expect(screen.getByTestId('mcp-sign-in-card')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Access level' })).toHaveValue('read');
  });

  it('Answer re-opens the dialog for that subject', async () => {
    renderDecisions(conversationDecision);
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(useAskUserQuestionUiStore.getState().reopenId).toBe('conv-20260716-6155');
  });

  describe('held handoff (PAN-4596)', () => {
    const heldDecision = {
      id: 'conv-held',
      source: 'conversation' as const,
      label: 'Bundle',
      kinds: ['heldKickoff'],
      since: '2026-10-04T13:19:27.000Z',
      blocking: false,
      heldKickoffFocus: 'Read the brief',
    };

    it('falls back to a fixed prompt without a focus', () => {
      const { heldKickoffFocus: _omit, ...withoutFocus } = heldDecision;
      renderDecisions(withoutFocus);
      expect(screen.getByText('Its kickoff was never sent. Open the conversation to start it.')).toBeTruthy();
    });

    it('a held row that also has a permission prompt keeps its Answer button', () => {
      renderDecisions({ ...heldDecision, kinds: ['permissionRequest', 'heldKickoff'], blocking: true });
      expect(screen.getByRole('button', { name: 'Answer' })).toBeTruthy();
    });
  });

  describe('turn-end label (PAN-4371)', () => {
    const turnEndDecision = {
      id: 'conv-20260929-0001',
      source: 'agent' as const,
      label: 'conv-20260929-0001',
      kinds: ['agentTurnEnded'],
      since: '2026-09-29T00:00:00.000Z',
      blocking: true,
      turnEndAssessment: { kind: 'asks_operator', confidence: 0.9, needsAnswer: true, model: 'm' },
    };

    it('shows the turn-end kind label when a confident assessment is present', () => {
      renderDecisions(turnEndDecision);
      expect(row(turnEndDecision.id)).toHaveTextContent('Asked you a question');
    });

    it('falls back to "Answer the agent" without a turn-end assessment', () => {
      const { turnEndAssessment: _omit, ...withoutAssessment } = turnEndDecision;
      renderDecisions(withoutAssessment);
      expect(row(turnEndDecision.id)).toHaveTextContent('Answer the agent');
    });
  });
});

describe('disk alert (PAN-5093)', () => {
  const diskAlertSnapshot = {
    level: 'critical' as const,
    path: '/home/op/.overdeck',
    availableBytes: 1.2 * 1024 ** 3,
    totalBytes: 100 * 1024 ** 3,
    warningBytes: 5 * 1024 ** 3,
    criticalBytes: 2 * 1024 ** 3,
    since: '2026-11-06T17:00:00.000Z',
    checkedAt: '2026-11-06T17:00:30.000Z',
    measuring: false,
    holders: null,
  };
  const diskAlertDecision = {
    id: 'disk-alert',
    source: 'agent' as const,
    label: 'Disk critical',
    kinds: ['diskCritical'],
    since: diskAlertSnapshot.since,
    blocking: true,
    diskAlert: diskAlertSnapshot,
  };

  it('renders disk-alert-card, with no Answer button', () => {
    renderDecisions(diskAlertDecision);

    expect(screen.getByTestId('disk-alert-card')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });
});

describe('unreachable machine (PAN-5111)', () => {
  const row = {
    environmentId: 'env-air',
    label: 'Edwards-MacBook-Air.local',
    since: '2026-11-10T11:00:00.000Z',
    reason: 'answered 500',
  };
  const unreachableDecision = {
    id: 'unreachable:env-air',
    source: 'agent' as const,
    label: "Can't reach Edwards-MacBook-Air.local",
    kinds: ['machineUnreachable'],
    since: row.since,
    blocking: false,
    machineLabel: row.label,
    unreachableMachine: row,
  };

  it('renders unreachable-machine-card', () => {
    renderDecisions(unreachableDecision);

    const card = screen.getByTestId('unreachable-machine-card');
    expect(card.textContent).toContain("Can't reach Edwards-MacBook-Air.local; it may have items waiting.");
  });

  it('opens the Anywhere settings section', async () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    renderDecisions(unreachableDecision);
    await userEvent.click(screen.getByRole('button', { name: 'Open Machines' }));
    expect(pushState).toHaveBeenCalledWith({ tab: 'settings' }, '', '/settings');
    pushState.mockRestore();
  });
});

describe('harness update failure (PAN-5108)', () => {
  const failure = {
    binary: 'claude',
    label: 'Claude Code',
    error: 'npm ERR! code E404',
    cause: 'other' as const,
    blocksModel: null,
    command: 'npm install -g --prefix /p @anthropic-ai/claude-code@latest',
    failedAt: '2026-11-10T12:01:00.000Z',
  };
  const harnessDecision = {
    id: 'harness-update:claude',
    source: 'agent' as const,
    label: 'Claude Code update failed',
    kinds: ['harnessUpdateFailed'],
    since: failure.failedAt,
    blocking: false,
    harnessUpdate: failure,
  };

  it('renders harness-update-card', () => {
    renderDecisions(agentDecision, harnessDecision);

    expect(screen.getByTestId('harness-update-card')).toHaveTextContent('Claude Code update failed');
  });
});

describe('connector notice (PAN-5070 W-11)', () => {
  const notice = {
    id: 'notice-1',
    connectorId: 'conn-1',
    name: 'Grok Bot',
    scopes: ['read:state', 'read:conversations', 'tell'],
    pairedAt: '2026-11-10T00:00:00.000Z',
  };
  const connectorNoticeDecision = {
    id: 'connector-notice:notice-1',
    source: 'agent' as const,
    label: 'Grok Bot connected',
    kinds: ['connectorConnected'],
    since: notice.pairedAt,
    blocking: false,
    connectorNotice: notice,
  };

  let fetchMock: ReturnType<typeof vi.fn>;

  function jsonResponse(status: number, body: unknown): Response {
    return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
  }

  function mockConnectorRoutes() {
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/connectors/requests/notice-1/dismiss' && init?.method === 'POST') return Promise.resolve(jsonResponse(200, { ok: true }));
      if (url === '/api/connectors/conn-1' && init?.method === 'DELETE') return Promise.resolve(jsonResponse(200, { ok: true }));
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('connectorNoticeDecisions returns a non-blocking row with kind connectorConnected', () => {
    const decisions = connectorNoticeDecisions([notice]);
    expect(decisions).toEqual([{
      id: 'connector-notice:notice-1',
      source: 'agent',
      label: 'Grok Bot connected',
      kinds: ['connectorConnected'],
      since: notice.pairedAt,
      blocking: false,
      connectorNotice: notice,
    }]);
  });

  it('renders the card with "Grok Bot connected with Read + Tell"', () => {
    mockConnectorRoutes();
    renderDecisions(connectorNoticeDecision);

    expect(screen.getByTestId('connector-notice-card')).toHaveTextContent('Grok Bot connected with Read + Tell');
  });

  it('Dismiss POSTs /api/connectors/requests/notice-1/dismiss', async () => {
    mockConnectorRoutes();
    renderDecisions(connectorNoticeDecision);

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(fetchMock.mock.calls.some(([input, init]) =>
      input.toString() === '/api/connectors/requests/notice-1/dismiss' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true);
  });

  it('Revoke, after confirming, sends DELETE /api/connectors/conn-1', async () => {
    mockConnectorRoutes();
    renderDecisions(connectorNoticeDecision);

    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(fetchMock.mock.calls.some(([input, init]) =>
      input.toString() === '/api/connectors/conn-1' && (init as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  });

  // PAN-6057 near-limit-needs-you.ac3
  it('renders a near-limit row as a PlanUsageAlertCard', () => {
    const window = { id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 84, resetsAt: null, windowMinutes: 10080, modelScope: null, limitReached: false };
    renderDecisions({
      id: 'plan-usage-near:claude:native:weekly:none', source: 'agent', label: 'Claude weekly at 84%', kinds: ['planUsageAlert'],
      since: '2026-12-05T12:00:00.000Z', blocking: false, planUsageAlert: { provider: 'claude', providerName: 'Claude', window },
    });
    expect(screen.getByTestId('plan-usage-alert-card')).toHaveTextContent('Claude weekly at 84%');
    expect(screen.getByRole('button', { name: 'Open usage' })).toBeTruthy();
  });
});
