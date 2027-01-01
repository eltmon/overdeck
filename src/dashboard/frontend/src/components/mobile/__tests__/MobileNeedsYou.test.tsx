import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Decision, DecisionsFreshness } from '../../../lib/useDecisions';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { ANYWHERE_STATUS_QUERY_KEY } from '../../Settings/anywhere/anywhereApi';
import { MobileNeedsYou } from '../MobileNeedsYou';

let decisions: Decision[] = [];
/** Items without a decision: a Flywheel request, an issue, a system row. */
let textItems: NeedsYouItem[] = [];
// PAN-6220: fresh by default (loaded, live, fetched after any subject opened) so pre-existing tests keep their meaning.
let freshness: DecisionsFreshness;
/** What the page's own feed holds. */
let ownSubjects: unknown[] = [];
const fresh = (): DecisionsFreshness => ({ loaded: true, live: true, conversationsAt: Number.MAX_SAFE_INTEGER, refresh: vi.fn() });
vi.mock('../../../lib/useDecisions', () => ({ useDecisionsFreshness: () => freshness, usePendingInputSubjects: () => ownSubjects }));
// The list as the selector gives it: each decision or waiting agent an item, without what this tab answered.
vi.mock('../../../lib/selectors/needsYou', async () => {
  const { useAskUserQuestionUiStore: store } = await import('../../../lib/askUserQuestionUiStore');
  const { decisionItem } = await import('../../../test-utils/needsYouItem');
  return {
    useNeedsYouItems: () => {
      const answered = store((state) => state.answeredToolUseIds);
      return decisions
        .filter((decision) => !answered.has(decision.pendingAskUserQuestion?.toolUseId ?? ''))
        .map(decisionItem)
        .concat(textItems);
    },
  };
});

function auq(id: string, source: Decision['source'], toolUseId: string, labels: string[], extra: Partial<Decision> = {}): Decision {
  return {
    id,
    source,
    label: id,
    kinds: ['askUserQuestion'],
    since: '2026-11-01T00:00:00.000Z',
    blocking: true,
    pendingAskUserQuestion: {
      toolUseId,
      askedAt: '2026-11-01T00:00:00.000Z',
      questions: [{ question: `Question for ${id}?`, options: labels.map((label) => ({ label })) }],
    },
    ...extra,
  } as Decision;
}

function okFetch() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof okFetch>): { url: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
  return { url, body: JSON.parse(String(init.body)) };
}

function secretRequestDecision(): Decision {
  return {
    id: '0123456789abcdef0123456789abcdef',
    source: 'conversation',
    label: 'abc',
    kinds: ['secretRequest'],
    since: '2026-11-04T00:00:00.000Z',
    blocking: true,
    agentRequest: {
      id: '0123456789abcdef0123456789abcdef',
      kind: 'secret',
      name: 'OPENAI_API_KEY',
      prompt: 'The key',
      agentId: 'abc',
      agentKind: 'conversation',
      issueId: null,
      expiresAt: '2026-11-04T00:10:00.000Z',
    },
  };
}

function renderWithViewer(viewerKind: 'root-session' | 'device') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: viewerKind } });
  return render(<QueryClientProvider client={client}><MobileNeedsYou subjectId={null} /></QueryClientProvider>);
}

async function answer(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  });
}

describe('MobileNeedsYou', () => {
  beforeEach(() => {
    decisions = [];
    textItems = [];
    ownSubjects = [];
    freshness = fresh();
    useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('PAN-7710: a Flywheel request is read and answered here, other text rows still name the desktop', async () => {
    const flywheel = { key: 'which name?', text: 'Which name?', label: 'Which name?', context: 'Which **name** should it get?', firstRaisedAt: '2026-12-27T18:35:00.000Z' };
    textItems = [
      { key: 'flywheel:which name?', kind: 'flywheel', title: 'Flywheel', ask: 'Which name?', open: vi.fn(), flywheel },
      { key: 'flywheel:old', kind: 'flywheel', title: 'From an older server', ask: 'Old request', open: vi.fn() },
      { key: 'issue:PAN-1', kind: 'issue', title: 'An issue', ask: 'Needs a person', open: vi.fn(), issueId: 'PAN-1' },
    ];
    const fetchMock = okFetch();
    const { container } = render(<MobileNeedsYou subjectId={null} />);
    const [request, old, issue] = [...container.querySelectorAll<HTMLElement>('[data-needs-you-key]')];
    expect(request).not.toHaveTextContent('Act on it from the desktop dashboard.');
    expect(old).toHaveTextContent('Act on it from the desktop dashboard.');
    expect(issue).toHaveTextContent('Act on it from the desktop dashboard.');
    expect(within(request!).getByText('name').tagName).toBe('STRONG');

    fireEvent.change(within(request!).getByLabelText('Your answer to the Flywheel'), { target: { value: 'Overdeck' } });
    fireEvent.click(within(request!).getByRole('button', { name: 'Send' }));
    expect(await within(request!).findByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look');
    const sent = fetchMock.mock.calls.map((call) => (call as unknown as [string, RequestInit])).find(([url]) => url.endsWith('/message'))!;
    expect(sent[0]).toBe('/api/conversations/conv-flywheel/message');
    expect(JSON.parse(String(sent[1].body)).message).toContain('Answer: Overdeck');
  });

  it('PAN-5208: shows the empty state with its title', () => {
    const { container } = render(<MobileNeedsYou subjectId={null} />);
    const empty = container.querySelector('[data-component="mobile-empty-state"]');
    expect(empty?.textContent).toContain('Nothing needs you.');
  });

  it('PAN-5208: marks only blocking rows with the Blocking dot', () => {
    decisions = [
      auq('blocker', 'agent', 'tu-b', ['Yes']),
      { id: 'waiter', source: 'conversation', label: 'waiter', kinds: ['heldKickoff'], since: '2026-11-01T00:00:00.000Z', blocking: false },
    ];
    const { container } = render(<MobileNeedsYou subjectId={null} />);
    const blocker = container.querySelector('[data-subject-id="blocker"] > button');
    const waiter = container.querySelector('[data-subject-id="waiter"] > button');
    expect(blocker?.textContent).toContain('Blocking');
    expect(waiter?.textContent).not.toContain('Blocking');
  });

  it('PAN-5208: names the machine in the secondary line', () => {
    decisions = [auq('remote', 'conversation', 'tu-r', ['Yes'], { machineLabel: 'desk', remote: true })];
    const { container } = render(<MobileNeedsYou subjectId={null} />);
    const row = container.querySelector('[data-subject-id="remote"] > button');
    expect(row?.textContent).toContain('on desk');
  });

  it('shows the decision context under the question', () => {
    decisions = [auq('a1', 'agent', 'operator-decision:q1', ['Yes', 'No'], {
      pendingAskUserQuestion: {
        toolUseId: 'operator-decision:q1',
        askedAt: '2026-11-01T00:00:00.000Z',
        questions: [{ question: 'Pick a path.', context: '- tried A\n- tried B', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    })];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Pick a path.')).toBeInTheDocument();
    expect(screen.getByText(/tried A/)).toBeInTheDocument();
  });

  it('renders no context paragraph when the question has none', () => {
    decisions = [auq('a1', 'agent', 't1', ['Yes', 'No'])];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.queryByText(/tried A/)).toBeNull();
  });

  it('sends an agent answer to answer-question and removes the card', async () => {
    decisions = [auq('a1', 'agent', 't1', ['Yes', 'No'])];
    const fetchMock = okFetch();
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await answer('Yes');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall(fetchMock)).toEqual({ url: '/api/agents/a1/answer-question', body: { answers: ['Yes'], toolUseId: 't1' } });
    expect(useAskUserQuestionUiStore.getState().answeredToolUseIds.has('t1')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('sends an ohmypi conversation answer to pi-ask-answer', async () => {
    decisions = [auq('conv-pi', 'conversation', 't2', ['Go'], { harness: 'ohmypi' })];
    const fetchMock = okFetch();
    render(<MobileNeedsYou subjectId={null} />);
    await answer('Go');
    expect(lastCall(fetchMock)).toEqual({ url: '/api/conversations/conv-pi/pi-ask-answer', body: { toolUseId: 't2', answers: ['Go'] } });
  });

  it('sends a codex approval option number', async () => {
    decisions = [auq('codex-conv', 'conversation', 'codex-approval:x', ['1. Deny', '2. Allow'])];
    const fetchMock = okFetch();
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.queryByRole('button', { name: 'Type an answer' })).not.toBeInTheDocument();
    await answer('2. Allow');
    expect(lastCall(fetchMock)).toEqual({
      url: '/api/conversations/codex-conv/codex-approval',
      body: { optionNumber: 2, toolUseId: 'codex-approval:x' },
    });
  });

  it('expands the ?subject= row and collapses the first', () => {
    decisions = [auq('first', 'agent', 't-first', ['A']), auq('second', 'agent', 't-second', ['B'])];
    const { container } = render(<MobileNeedsYou subjectId="second" />);
    expect(container.querySelector('[data-subject-id="first"]')).toHaveAttribute('data-expanded', 'false');
    expect(container.querySelector('[data-subject-id="second"]')).toHaveAttribute('data-expanded', 'true');
    expect(screen.queryByText('This question was already answered.')).not.toBeInTheDocument();
  });

  it('opens the card of the question a notification names, and no other (PAN-8359)', () => {
    const asked = (id: string): Decision => ({
      id, source: 'conversation', label: `Question ${id}`, kinds: ['agentQuestion'], since: '2026-12-31T08:00:00.000Z', blocking: false,
      agentQuestion: {
        id, askerKind: 'conversation', askerId: 'colors', askerLabel: 'Colors', askerEnded: false, issueId: null, title: `Question ${id}`, context: '', choices: [{ label: 'Red', effect: '' }],
        recommended: 0, careful: false, link: null, allowFreeAnswer: true, askedAt: '2026-12-31T08:00:00.000Z', status: 'open', answer: null, lastError: null, source: 'codex',
      },
    });
    decisions = [asked('q-00000001'), asked('q-00000002')];
    const { container } = render(<QueryClientProvider client={new QueryClient()}><MobileNeedsYou subjectId="q-00000002" /></QueryClientProvider>);
    const isOpen = (id: string) => container.querySelector(`[data-subject-id="${id}"] button`)?.getAttribute('aria-expanded');
    expect([isOpen('q-00000001'), isOpen('q-00000002')]).toEqual(['false', 'true']);
  });

  it('shows the usage-limit entry for a session that it holds, without a loading row (PAN-7318)', () => {
    decisions = [{
      id: 'usage-limit-hold', source: 'agent', label: '1 agent stopped on the weekly usage limit', kinds: ['usageLimit'], since: '2026-12-24T00:00:00.000Z', blocking: true,
      usageLimitHold: { entries: [{ id: 'held', since: '2026-12-24T00:00:00.000Z' }], run: null } as unknown as Decision['usageLimitHold'],
    }];
    ownSubjects = [{ agentId: 'held', source: 'conversation', kinds: ['usageLimit'], permissionRequestIds: [], since: '' }];
    const { container } = render(<MobileNeedsYou subjectId="held" />);
    expect(screen.getByText('1 agent stopped on the weekly usage limit')).toBeInTheDocument();
    expect(container.querySelector('[data-component="mobile-needs-you-subject-skeleton"]')).toBeNull();
    expect(screen.queryByText('This question was already answered.')).toBeNull();
  });

  it('PAN-8200: a step of a bot opens at its exact place on the phone, and one of another computer does not', () => {
    const row = (key: string, hostId: string) => ({
      key, title: `Step ${key}`, ask: `Ops asks to do one step (${key})`, blocking: true, hostId,
      entry: { kind: 'entry', key, source: 'managed-bots', message: 'Ops asks to do one step.', link: '/bots?view=approvals&step=mbe_1' },
    }) as unknown as NeedsYouItem;
    textItems = [row('here', 'env-1')];
    renderWithViewer('device');
    fireEvent.click(screen.getByRole('button', { name: 'Look and decide: Step here' }));
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/bots?view=approvals&step=mbe_1');
    window.history.replaceState(null, '', '/');
  });

  it('says an unknown subject was already answered', () => {
    decisions = [auq('first', 'agent', 't-first', ['A'])];
    render(<MobileNeedsYou subjectId="gone" />);
    expect(screen.getByText('This question was already answered.')).toBeInTheDocument();
  });

  it('shows Open and no options for a permission row', () => {
    decisions = [{
      id: 'conv-perm',
      source: 'conversation',
      label: 'conv-perm',
      kinds: ['permissionRequest'],
      since: '2026-11-01T00:00:00.000Z',
      blocking: true,
    }];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByRole('button', { name: 'Open' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('PAN-5541: shows the D10 secret text and no Open for a device viewer, even from a conversation', () => {
    decisions = [secretRequestDecision()];
    renderWithViewer('device');
    expect(screen.getByText(
      "Answer this on desk's own dashboard. A secret can be typed only in a browser on desk itself, so it never crosses the network.",
    )).toBeInTheDocument();
    expect(screen.queryByText('Answer on the desktop')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('PAN-5541: shows the password input for a root-session viewer', () => {
    decisions = [secretRequestDecision()];
    renderWithViewer('root-session');
    expect(screen.getByLabelText('Value for OPENAI_API_KEY')).toHaveAttribute('type', 'password');
  });

  it('PAN-7797: opens the sign-in page of a waiting agent on the phone, at its own address', () => {
    decisions = [{
      id: 'sign-in:PAN-6604',
      source: 'agent',
      label: 'Sign in to Slack for PAN-6604',
      issueId: 'PAN-6604',
      kinds: ['signInRequest'],
      since: '2026-12-28T00:00:00.000Z',
      blocking: true,
      agentRequest: {
        id: 'sign-in:PAN-6604', kind: 'sign-in', browser: 'overdeck', agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604', expiresAt: '2026-12-29T00:00:00.000Z',
        signIns: [{ id: 'request-1', agentId: 'agent-pan-6604', agentKind: 'agent', site: 'Slack', reason: 'To create the Slack app', tabId: 'tab-1', url: null, why: null }],
      },
    }];
    window.history.replaceState({}, '', '/m');
    const { container } = renderWithViewer('device');
    expect(container.querySelector('input')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Open in Overdeck's browser" }));
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?signIn=sign-in%3APAN-6604');
    window.history.replaceState({}, '', '/');
  });

  it('PAN-4946: shows "Approve on the desktop" and no Open for an MCP sign-in', () => {
    decisions = [{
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
        redirectHost: 'localhost',
        requestedLevel: 'operate',
        ingress: null,
        clientIp: '127.0.0.1',
        createdAt: '2026-11-04T00:00:00.000Z',
        expiresAt: '2026-11-04T00:10:00.000Z',
      },
    }];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Approve on the desktop')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('PAN-5686: shows "Approve on the desktop" and no Open for a bot access request', () => {
    decisions = [{
      id: `connector-request:${'ab'.repeat(16)}`,
      source: 'agent',
      label: 'desk-bot asks to connect',
      kinds: ['connectorRequest'],
      since: '2026-12-01T12:00:00.000Z',
      blocking: true,
      connectorRequest: {
        id: 'ab'.repeat(16),
        name: 'desk-bot',
        platform: 'hermes',
        scopes: ['read:state', 'tell'],
        code: '123 456',
        createdAt: '2026-12-01T12:00:00.000Z',
        expiresAt: '2026-12-01T12:30:00.000Z',
      },
    }];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Approve on the desktop')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('PAN-6517: renders a budget hold as a read-only line, no Open', () => {
    decisions = [{
      id: 'budget-hold:h1',
      source: 'agent',
      label: 'DEMO-1 paused by its book budget',
      issueId: 'DEMO-1',
      kinds: ['budgetHold'],
      since: '2026-12-14T12:00:00.000Z',
      blocking: true,
      budgetHold: {
        id: 'h1', issueId: 'DEMO-1', projectKey: 'demo', scope: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted',
        detail: { settled: 8, inFlight: 2, limit: 10 }, createdAt: '2026-12-14T12:00:00.000Z',
      },
    }];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Resume on the desktop dashboard.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('PAN-5856: renders the usage-limit hold as a read-only line, no Open or Answer', () => {
    decisions = [{
      id: 'usage-limit-hold',
      source: 'agent',
      label: '2 agents stopped on the weekly usage limit, resets Sun, Dec 6, 8:00 PM',
      kinds: ['usageLimit'],
      since: '2026-12-02T21:00:00.000Z',
      blocking: true,
      usageLimitHold: { entries: [], run: null, autoResumeEnabled: true },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Resume all now from the desktop dashboard.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('PAN-7651: says that the connection to Claude keeps breaking; a conversation opens, an agent has no answer to give', () => {
    const pendingQuestionPrompt = 'The connection to Claude keeps breaking. Overdeck stopped trying. Open it and send a message to go on.';
    const row = { kinds: ['connectionBroke'], since: '2026-12-29T12:00:00.000Z', blocking: true, pendingQuestionPrompt };
    decisions = [{ ...row, id: 'talk', source: 'conversation', label: 'Talk' }];
    const { unmount } = render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText(pendingQuestionPrompt)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open' })).toBeInTheDocument();
    unmount();
    decisions = [{ ...row, id: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', label: 'PAN-1 work' }];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText(pendingQuestionPrompt)).toBeVisible();
    expect(screen.queryByText('Answer on the desktop')).toBeNull();
  });

  it('PAN-7324: names a plan home that drifts, and leaves the repair to the desktop', () => {
    decisions = [{
      id: 'plan-home-drift:demo', source: 'agent', label: 'Demo: Backlog order and order books are only saved on this computer', kinds: ['planHomeDrift'],
      since: '2026-12-20T00:00:00.000Z', blocking: false,
      planHomeDrift: { project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'GitHub', commits: 21, since: '2026-12-20T12:00:00.000Z', onlyOrder: true, why: null, details: null },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Demo: Backlog order and order books are only saved on this computer')).toBeInTheDocument();
    expect(screen.getByText('Since December 20, 21 changes have not reached GitHub. Repair it from the desktop dashboard.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  });

  it('PAN-7895: names a new channel as people to allow, and leaves the list to the desktop', () => {
    decisions = [{
      id: 'chat-place:slack:T1:C0WEB', source: 'agent', label: 'People to allow', kinds: ['chatPlace'], since: '2026-12-29T12:00:00.000Z', blocking: false,
      chatPlace: { provider: 'slack', workspaceId: 'T1', place: 'C0WEB', label: '#web', offeredAt: '2026-12-29T12:00:00.000Z' },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getAllByText('People to allow').length).toBeGreaterThan(0);
    expect(screen.getByText('Allow people in the dashboard on your computer.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('PAN-5108: renders a failed harness update as a read-only line, no Open or Answer', () => {
    decisions = [{
      id: 'harness-update:claude',
      source: 'agent',
      label: 'Claude Code update failed',
      kinds: ['harnessUpdateFailed'],
      since: '2026-11-10T12:01:00.000Z',
      blocking: false,
      harnessUpdate: {
        binary: 'claude',
        label: 'Claude Code',
        error: 'npm ERR! code E404',
        cause: 'other',
        blocksModel: null,
        command: 'npm install -g --prefix /p @anthropic-ai/claude-code@latest',
        failedAt: '2026-11-10T12:01:00.000Z',
      },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Update failed. Overdeck retries at the next daily check.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('PAN-6906: renders the hourly-retry sentence for a temporary cause', () => {
    decisions = [{
      id: 'harness-update:opencode',
      source: 'agent',
      label: 'OpenCode update failed',
      kinds: ['harnessUpdateFailed'],
      since: '2026-11-10T12:01:00.000Z',
      blocking: false,
      harnessUpdate: {
        binary: 'opencode',
        label: 'OpenCode',
        error: 'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
        cause: 'temporary',
        blocksModel: null,
        command: 'opencode upgrade',
        failedAt: '2026-11-10T12:01:00.000Z',
      },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('Update failed. Overdeck retries within the hour.')).toBeInTheDocument();
  });

  it('PAN-6896: renders a GitHub App that lacks something as a read-only line, no Open or Answer', () => {
    decisions = [{
      id: 'github-app',
      source: 'agent',
      label: 'GitHub App needs an update',
      kinds: ['githubAppIncomplete'],
      since: '2026-12-20T00:00:00.000Z',
      blocking: false,
      githubApp: {},
    }] as unknown as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText("Update the App's permissions from the desktop dashboard.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('PAN-5093: renders the disk alert text with the biggest holder, no Open or Answer', () => {
    decisions = [{
      id: 'disk-alert',
      source: 'agent',
      label: 'Disk low',
      kinds: ['diskLow'],
      since: '2026-11-06T17:00:00.000Z',
      blocking: false,
      diskAlert: {
        level: 'warning',
        path: '/home/op/.overdeck',
        availableBytes: 4.1 * 1024 ** 3,
        totalBytes: 100 * 1024 ** 3,
        warningBytes: 5 * 1024 ** 3,
        criticalBytes: 2 * 1024 ** 3,
        since: '2026-11-06T17:00:00.000Z',
        checkedAt: '2026-11-06T17:00:30.000Z',
        measuring: false,
        holders: {
          measuredAt: '2026-11-06T17:00:30.000Z',
          incomplete: false,
          holders: [
            { label: 'a volume nobody could measure', path: null, bytes: null },
            { label: '~/.overdeck/transcript-preservation', path: '/home/op/.overdeck/transcript-preservation', bytes: 53 * 1024 ** 3 },
          ],
        },
      },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('4.1 GiB free · biggest: ~/.overdeck/transcript-preservation 53.0 GiB · free space on the desktop')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
  });

  it('PAN-5093: omits the "biggest" part when holders are null', () => {
    decisions = [{
      id: 'disk-alert',
      source: 'agent',
      label: 'Disk low',
      kinds: ['diskLow'],
      since: '2026-11-06T17:00:00.000Z',
      blocking: false,
      diskAlert: {
        level: 'warning',
        path: '/home/op/.overdeck',
        availableBytes: 4.1 * 1024 ** 3,
        totalBytes: 100 * 1024 ** 3,
        warningBytes: 5 * 1024 ** 3,
        criticalBytes: 2 * 1024 ** 3,
        since: '2026-11-06T17:00:00.000Z',
        checkedAt: '2026-11-06T17:00:30.000Z',
        measuring: true,
        holders: null,
      },
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText('4.1 GiB free · free space on the desktop')).toBeInTheDocument();
  });

  it('PAN-5111: shows a Can\'t reach row with no Open or Send button', () => {
    const row = { environmentId: 'env-air', label: 'Edwards-MacBook-Air.local', since: '2026-11-10T11:00:00.000Z', reason: 'answered 500' };
    decisions = [{
      id: 'unreachable:env-air',
      source: 'agent',
      label: "Can't reach Edwards-MacBook-Air.local",
      kinds: ['machineUnreachable'],
      since: row.since,
      blocking: false,
      machineLabel: row.label,
      unreachableMachine: row,
    }] as Decision[];
    render(<MobileNeedsYou subjectId={null} />);
    expect(screen.getByText("Can't reach Edwards-MacBook-Air.local")).toBeInTheDocument();
    expect(screen.getByText("Can't reach machine")).toBeInTheDocument();
    expect(screen.getByText("Can't reach Edwards-MacBook-Air.local; it may have items waiting.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('shows the server error under the card and un-marks the question', async () => {
    decisions = [auq('a1', 'agent', 't1', ['Yes'])];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })));
    render(<MobileNeedsYou subjectId={null} />);
    await answer('Yes');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'));
    expect(useAskUserQuestionUiStore.getState().answeredToolUseIds.has('t1')).toBe(false);
  });

  it('sends typed text instead of the selection', async () => {
    decisions = [auq('c1', 'conversation', 't3', ['Yes'], { harness: 'claude-code' })];
    const fetchMock = okFetch();
    render(<MobileNeedsYou subjectId={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Type an answer' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), { target: { value: 'Use the other branch' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    });
    expect(lastCall(fetchMock)).toEqual({
      url: '/api/conversations/c1/message',
      body: { message: 'Operator answered the pending question:\n\nQ: Question for c1?\nA: Use the other branch', answersToolUseId: 't3' },
    });
  });

  describe('loading states (PAN-6220 FR-3–FR-5)', () => {
    const ANSWERED = 'This question was already answered.';
    const EMPTY = 'Nothing needs you.';

    it("a subject that is not loaded yet shows the skeleton, never 'already answered' or 'Nothing needs you'", () => {
      freshness = { ...fresh(), loaded: false, conversationsAt: 0 };
      const { container } = render(<MobileNeedsYou subjectId="conv-a" />);
      expect(container.querySelector('[data-component="mobile-needs-you-skeleton"]')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByText(ANSWERED)).not.toBeInTheDocument();
      expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    });

    it('a subject missing from rows fetched before it opened shows the subject skeleton and refreshes once', () => {
      freshness = { ...fresh(), conversationsAt: 0 };
      decisions = [auq('other', 'agent', 't-other', ['A'])];
      const { container, rerender } = render(<MobileNeedsYou subjectId="conv-a" />);
      expect(container.querySelector('[data-component="mobile-needs-you-subject-skeleton"]')).toHaveAttribute('aria-busy', 'true');
      expect(container.querySelector('[data-subject-id="other"]')).toBeInTheDocument();
      expect(screen.queryByText(ANSWERED)).not.toBeInTheDocument();
      rerender(<MobileNeedsYou subjectId="conv-a" />);
      rerender(<MobileNeedsYou subjectId="conv-a" />);
      expect(freshness.refresh).toHaveBeenCalledTimes(1);
    });

    it("a subject missing after a fresh fetch says 'already answered'", () => {
      decisions = [auq('other', 'agent', 't-other', ['A'])];
      const { container } = render(<MobileNeedsYou subjectId="conv-a" />);
      expect(screen.getByText(ANSWERED)).toBeInTheDocument();
      expect(container.querySelector('[data-component="mobile-needs-you-subject-skeleton"]')).not.toBeInTheDocument();
      expect(freshness.refresh).not.toHaveBeenCalled();
    });

    it("the subject's question renders with its answer buttons once its row arrives", () => {
      freshness = { ...fresh(), conversationsAt: 0 };
      const { container, rerender } = render(<MobileNeedsYou subjectId="conv-a" />);
      expect(container.querySelector('[data-component="mobile-needs-you-skeleton"]')).toBeInTheDocument();
      decisions = [auq('conv-a', 'conversation', 't-a', ['Ship it', 'Hold'])];
      freshness = fresh();
      rerender(<MobileNeedsYou subjectId="conv-a" />);
      expect(container.querySelector('[data-subject-id="conv-a"]')).toHaveAttribute('data-expanded', 'true');
      expect(screen.getByRole('button', { name: 'Ship it' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Hold' })).toBeInTheDocument();
      expect(screen.queryByText(ANSWERED)).not.toBeInTheDocument();
      expect(container.querySelector('[data-component="mobile-needs-you-skeleton"]')).not.toBeInTheDocument();
    });

    it("no rows and not loaded shows the list skeleton, not 'Nothing needs you'", () => {
      freshness = { ...fresh(), loaded: false, conversationsAt: 0 };
      const { container } = render(<MobileNeedsYou subjectId={null} />);
      expect(container.querySelector('[data-component="mobile-needs-you-skeleton"]')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    });

    it("no rows, loaded, no subject shows 'Nothing needs you.'", () => {
      const { container } = render(<MobileNeedsYou subjectId={null} />);
      expect(screen.getByText(EMPTY)).toBeInTheDocument();
      expect(container.querySelector('[data-component="mobile-needs-you-skeleton"]')).not.toBeInTheDocument();
    });

    it('while the stream is not live, a missing subject stays pending', () => {
      freshness = { ...fresh(), live: false };
      decisions = [auq('other', 'agent', 't-other', ['A'])];
      const { container } = render(<MobileNeedsYou subjectId="conv-a" />);
      expect(container.querySelector('[data-component="mobile-needs-you-subject-skeleton"]')).toBeInTheDocument();
      expect(screen.queryByText(ANSWERED)).not.toBeInTheDocument();
    });
  });
});
