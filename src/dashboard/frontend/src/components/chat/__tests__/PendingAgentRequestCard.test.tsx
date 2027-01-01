/**
 * PAN-5541 WI-6: the pinned agent-request card — `isOwnedBy`'s D7 owner
 * match, and `PendingAgentRequestCards` rendering `AgentRequestCard` for
 * exactly the requests owned by its chrome.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { isOwnedBy, PendingAgentRequestCards } from '../PendingAgentRequestCard';
import { ANYWHERE_STATUS_QUERY_KEY } from '../../Settings/anywhere/anywhereApi';
import { AGENT_QUESTIONS_QUERY_KEY, type AgentQuestion } from '../../../lib/agentQuestions';
import type { AgentRequestRow, Decision } from '../../../lib/useDecisions';

const secretRequest: NonNullable<Decision['agentRequest']> = {
  id: 'req-1',
  kind: 'secret',
  name: 'OPENAI_API_KEY',
  prompt: 'The key for the eval run',
  agentId: 'alpha',
  agentKind: 'conversation',
  issueId: 'PAN-1',
  expiresAt: '2026-11-04T00:10:00.000Z',
};

const row: AgentRequestRow = {
  id: 'req-1',
  kind: 'secret',
  agentId: 'alpha',
  agentKind: 'conversation',
  issueId: 'PAN-1',
  label: 'alpha',
  name: 'OPENAI_API_KEY',
  prompt: 'The key for the eval run',
  createdAt: '2026-11-04T00:00:00.000Z',
  expiresAt: '2026-11-04T00:10:00.000Z',
};

function renderFor(owner: Parameters<typeof PendingAgentRequestCards>[0]['owner'], rows: AgentRequestRow[], questions: AgentQuestion[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['agent-requests'], rows);
  client.setQueryData(AGENT_QUESTIONS_QUERY_KEY, { questions, endedIds: [] });
  client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: 'root-session' } });
  return render(<QueryClientProvider client={client}><PendingAgentRequestCards owner={owner} /></QueryClientProvider>);
}

describe('isOwnedBy (D7)', () => {
  it('gives an entry with the sign-ins of two agents to each of them (PAN-7797)', () => {
    const first = { id: 'request-1', agentId: 'agent-pan-7', agentKind: 'agent', site: 'Slack', reason: 'r', tabId: 'tab-1' } as const;
    const second = { ...first, id: 'request-2', agentId: 'beta', agentKind: 'conversation' } as const;
    const group = { id: 'sign-in:PAN-7', kind: 'sign-in', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', expiresAt: '', signIns: [first, second] } as const;
    const request = { ...group, signIns: [...group.signIns] };
    expect(isOwnedBy(request, { kind: 'agent', id: 'AGENT-PAN-7' })).toBe(true);
    expect(isOwnedBy(request, { kind: 'conversation', name: 'beta' })).toBe(true);
    expect(isOwnedBy(request, { kind: 'conversation', name: 'gamma' })).toBe(false);
  });

  it('matches an agent-owned request case-insensitively by id', () => {
    const request = { ...secretRequest, agentId: 'agent-pan-7', agentKind: 'agent' as const };
    expect(isOwnedBy(request, { kind: 'agent', id: 'AGENT-PAN-7' })).toBe(true);
    expect(isOwnedBy(request, { kind: 'conversation', name: 'agent-pan-7' })).toBe(false);
  });

  it('matches a conversation-owned request by exact name', () => {
    expect(isOwnedBy(secretRequest, { kind: 'conversation', name: 'alpha' })).toBe(true);
    expect(isOwnedBy(secretRequest, { kind: 'conversation', name: 'beta' })).toBe(false);
    expect(isOwnedBy(secretRequest, { kind: 'agent', id: 'alpha' })).toBe(false);
  });
});

describe('PendingAgentRequestCards (PAN-5541 WI-6)', () => {
  it('renders the password input inside data-testid="pinned-agent-requests" for the owning conversation (AC1)', () => {
    renderFor({ kind: 'conversation', name: 'alpha' }, [row]);
    expect(screen.getByTestId('pinned-agent-requests')).toBeInTheDocument();
    expect(screen.getByLabelText('Value for OPENAI_API_KEY')).toBeInTheDocument();
  });

  it('renders nothing for a request owned by another conversation (AC2)', () => {
    renderFor({ kind: 'conversation', name: 'beta' }, [row]);
    expect(screen.queryByTestId('pinned-agent-requests')).toBeNull();
  });
});

describe('questions from Codex\'s own tool (PAN-8359)', () => {
  const question: AgentQuestion = {
    id: 'q-00000001', askerKind: 'conversation', askerId: 'alpha', askerLabel: 'Alpha', askerEnded: false, issueId: null, title: 'Which color?', context: '',
    choices: [{ label: 'Red', effect: '' }, { label: 'Blue', effect: '' }], recommended: 1, careful: false, link: null, allowFreeAnswer: true,
    askedAt: '2026-12-31T08:00:00.000Z', status: 'open', answer: null, lastError: null, source: 'codex',
  };
  const { source: _source, ...fromPanAsk } = question;

  it('pins an open card in the conversation that asked, with the recommended choice first', () => {
    renderFor({ kind: 'conversation', name: 'alpha' }, [], [question, { ...question, id: 'q-00000002', askerId: 'beta' }, { ...fromPanAsk, id: 'q-00000003' }]);
    const cards = within(screen.getByTestId('pinned-agent-questions')).getAllByTestId('agent-question-card');
    expect(cards.map((card) => card.getAttribute('data-question-id'))).toEqual(['q-00000001']);
    expect(screen.getAllByTestId('agent-question-choice').map((choice) => choice.textContent)).toEqual(['BlueRecommended', 'Red']);
    expect(screen.queryByTestId('pinned-agent-requests')).toBeNull();
  });

  it('renders nothing for a question of another conversation or one from pan ask', () => {
    const { container } = renderFor({ kind: 'conversation', name: 'beta' }, [], [question, { ...fromPanAsk, id: 'q-00000003', askerId: 'beta' }]);
    expect(container).toBeEmptyDOMElement();
  });

  it('pins it for an agent too', () => {
    renderFor({ kind: 'agent', id: 'AGENT-PAN-7' }, [], [{ ...question, askerKind: 'agent', askerId: 'agent-pan-7' }]);
    expect(screen.getByTestId('pinned-agent-questions')).toBeInTheDocument();
  });
});
