/**
 * PAN-4941 (W-SEC1 WI-8): the secret request card — a root-session viewer
 * answers from a masked input that is cleared whatever the answer; any other
 * viewer is told where to answer; DecisionCard shows the card instead of the
 * generic Answer button. PAN-4942 (W-LINK1 WI-6): the machine-link
 * card opens Link a machine with the request id, or dismisses the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import { agentRequestElsewhereText, AgentRequestAnswer, AgentRequestCard } from '../AgentRequestCard';
import { DecisionCard } from '../DecisionCard';
import { ANYWHERE_STATUS_QUERY_KEY } from '../Settings/anywhere/anywhereApi';
import { useAnywhereDialogStore } from '../Settings/anywhere/anywhereDialogStore';
import * as useDecisionsModule from '../../lib/useDecisions';
import type { Decision } from '../../lib/useDecisions';

const REQUEST_ID = '0123456789abcdef0123456789abcdef';

const decision: Decision = {
  id: REQUEST_ID,
  source: 'agent',
  label: 'agent-pan-1 · PAN-1',
  kinds: ['secretRequest'],
  since: '2026-11-04T00:00:00.000Z',
  blocking: true,
  agentRequest: {
    id: REQUEST_ID,
    kind: 'secret',
    name: 'OPENAI_API_KEY',
    prompt: 'The key for the eval run',
    url: null,
    agentId: 'agent-pan-1',
    agentKind: 'agent',
    issueId: 'PAN-1',
    expiresAt: '2026-11-04T00:10:00.000Z',
  },
};

function renderAs(viewerKind: 'root-session' | 'device', ui: ReactElement = <AgentRequestCard decision={decision} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: viewerKind } });
  client.setQueryData(['agent-requests'], []);
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function mockFetch(status: number, json: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('AgentRequestCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a root-session viewer the prompt, the name, a password input, Send and Decline', () => {
    renderAs('root-session');
    expect(screen.getByTestId('agent-request-card')).toHaveAttribute('data-decision-id', REQUEST_ID);
    expect(screen.getByText('Secret requested')).toBeInTheDocument();
    expect(screen.getByText('The key for the eval run')).toBeInTheDocument();
    expect(screen.getByText('OPENAI_API_KEY')).toBeInTheDocument();
    expect(screen.getByLabelText('Value for OPENAI_API_KEY')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled();
  });

  it.each(['root-session', 'device'] as const)('shows a %s viewer the site, the reason and the button of a sign-in, without a password input (PAN-7797)', (viewer) => {
    const asker = { agentId: 'agent-pan-1', agentKind: 'agent' } as const;
    const signIn: Decision = {
      ...decision,
      id: 'sign-in:PAN-1',
      label: 'Sign in to Slack for PAN-1',
      kinds: ['signInRequest'],
      agentRequest: {
        ...asker, id: 'sign-in:PAN-1', kind: 'sign-in', browser: 'overdeck', issueId: 'PAN-1', expiresAt: '2026-12-29T00:00:00.000Z',
        signIns: [{ ...asker, id: REQUEST_ID, site: 'Slack', reason: 'To create the Slack app', tabId: 'tab-1', url: null, why: null }],
      },
    };
    const { container } = renderAs(viewer, <AgentRequestAnswer decision={signIn} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Slack: To create the Slack app');
    expect(screen.getByRole('button', { name: "Open in Overdeck's browser" })).toBeEnabled();
    expect(container.querySelector('input')).toBeNull();
  });

  it.each(['root-session', 'device'] as const)('shows a %s viewer the page of the key as a link, and only a root session the field (PAN-7838)', (viewer) => {
    if (decision.agentRequest?.kind !== 'secret') throw new Error('no secret');
    const url = 'https://api.slack.com/apps/A1/general?team=T1';
    const { container } = renderAs(viewer, <AgentRequestCard decision={{ ...decision, agentRequest: { ...decision.agentRequest, url } }} />);
    const link = screen.getByRole('link', { name: 'Open api.slack.com' });
    expect(link).toHaveAttribute('href', url);
    expect(link).toHaveAttribute('target', '_blank');
    // The link stands above the field.
    expect([...container.querySelectorAll('a, input')].map((element) => element.tagName)).toEqual(viewer === 'device' ? ['A'] : ['A', 'INPUT']);
  });

  it('shows no link for a secret without a page', () => {
    renderAs('root-session');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('posts { value } to the secret route and clears the input on success', async () => {
    const fetchMock = mockFetch(200, { requestId: REQUEST_ID, status: 'delivered' });
    renderAs('root-session');
    const input = screen.getByLabelText('Value for OPENAI_API_KEY');
    await userEvent.type(input, 'canary-value');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`/api/agent-requests/${REQUEST_ID}/secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' },
      body: JSON.stringify({ value: 'canary-value' }),
    });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears the input and shows the error when the answer fails', async () => {
    mockFetch(500, { error: 'could not write the secret file', code: 'write-failed' });
    renderAs('root-session');
    const input = screen.getByLabelText('Value for OPENAI_API_KEY');
    await userEvent.type(input, 'canary-value');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500: could not write the secret file');
    expect(input).toHaveValue('');
    expect(screen.getByRole('alert').textContent).not.toContain('canary-value');
  });

  it('posts an empty object to the decline route', async () => {
    const fetchMock = mockFetch(200, { requestId: REQUEST_ID, status: 'declined' });
    renderAs('root-session');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`/api/agent-requests/${REQUEST_ID}/decline`, expect.objectContaining({ method: 'POST', body: '{}' }));
  });

  it('tells any other viewer to answer on the machine and offers no input (D10)', () => {
    renderAs('device');
    expect(screen.getByText(
      "Answer this on desk's own dashboard. A secret can be typed only in a browser on desk itself, so it never crosses the network.",
    )).toBeInTheDocument();
    expect(screen.queryByLabelText('Value for OPENAI_API_KEY')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  });

  it('tells a device viewer to answer in a browser when the machine label is unknown (D10)', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: null, viewer: { kind: 'device' } });
    client.setQueryData(['agent-requests'], []);
    render(<QueryClientProvider client={client}><AgentRequestCard decision={decision} /></QueryClientProvider>);
    expect(screen.getByText(
      'Answer this in a browser on the machine that runs this dashboard. A secret can be typed only there, so it never crosses the network.',
    )).toBeInTheDocument();
  });

  it('onAnswered("sent") fires after a 200 Send', async () => {
    mockFetch(200, { requestId: REQUEST_ID, status: 'delivered' });
    const onAnswered = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: 'root-session' } });
    client.setQueryData(['agent-requests'], []);
    render(<QueryClientProvider client={client}><AgentRequestAnswer decision={decision} onAnswered={onAnswered} /></QueryClientProvider>);
    await userEvent.type(screen.getByLabelText('Value for OPENAI_API_KEY'), 'canary-value');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith('sent'));
  });

  it('is what DecisionCard shows for a secret request, with no Answer button', () => {
    renderAs('root-session', <DecisionCard decision={decision} renderRow={() => <button type="button">Answer</button>} />);
    expect(screen.getByTestId('agent-request-card')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  });
});

describe('AgentRequestCard for a machine-link request (PAN-4942)', () => {
  const linkDecision: Decision = {
    id: REQUEST_ID,
    source: 'agent',
    label: 'agent-pan-1 · PAN-1',
    kinds: ['machineLink'],
    since: '2026-11-04T00:00:00.000Z',
    blocking: true,
    agentRequest: {
      id: REQUEST_ID,
      kind: 'machine-link',
      hint: 'my desk Mac',
      agentId: 'agent-pan-1',
      agentKind: 'agent',
      issueId: 'PAN-1',
      expiresAt: '2026-11-05T00:00:00.000Z',
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    useAnywhereDialogStore.setState({ dialog: null, agentRequestId: null });
  });
  afterEach(() => {
    useAnywhereDialogStore.setState({ dialog: null, agentRequestId: null });
    vi.unstubAllGlobals();
  });

  it('shows a root-session viewer the hint, Link a machine… and Dismiss, and no password input', () => {
    renderAs('root-session', <AgentRequestCard decision={linkDecision} />);
    expect(screen.getByTestId('agent-request-card')).toHaveAttribute('data-blocking', 'true');
    expect(screen.getByText('Machine link requested')).toBeInTheDocument();
    expect(screen.getByText('agent-pan-1 · PAN-1 asks you to link a machine: my desk Mac')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link a machine…' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('opens Link a machine with the request id', async () => {
    const fetchMock = mockFetch(200, {});
    renderAs('root-session', <AgentRequestCard decision={linkDecision} />);
    await userEvent.click(screen.getByRole('button', { name: 'Link a machine…' }));
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: 'link-machine', agentRequestId: REQUEST_ID });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('onLinkOpened fires after Link a machine…', async () => {
    const onLinkOpened = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(ANYWHERE_STATUS_QUERY_KEY, { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: 'root-session' } });
    client.setQueryData(['agent-requests'], []);
    render(<QueryClientProvider client={client}><AgentRequestAnswer decision={linkDecision} onLinkOpened={onLinkOpened} /></QueryClientProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'Link a machine…' }));
    expect(onLinkOpened).toHaveBeenCalledTimes(1);
  });

  it('posts an empty object to the decline route on Dismiss', async () => {
    const fetchMock = mockFetch(200, { requestId: REQUEST_ID, status: 'declined' });
    renderAs('root-session', <AgentRequestCard decision={linkDecision} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`/api/agent-requests/${REQUEST_ID}/decline`, expect.objectContaining({ method: 'POST', body: '{}' }));
  });

  it('tells any other viewer to answer on the machine and offers no buttons (D10)', () => {
    renderAs('device', <AgentRequestCard decision={linkDecision} />);
    expect(screen.getByText(
      "Answer this on desk's own dashboard. Machines can be linked only from a browser on desk itself.",
    )).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Link a machine…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('maps a machine-link row to one blocking decision with the hint, and a secret row as before', () => {
    const base = { id: REQUEST_ID, agentId: 'agent-pan-1', agentKind: 'agent' as const, issueId: 'PAN-1', label: 'agent-pan-1 · PAN-1', createdAt: '2026-11-04T00:00:00.000Z' };
    expect(useDecisionsModule.agentRequestDecisions([
      { ...base, kind: 'machine-link', hint: 'my desk Mac', expiresAt: '2026-11-05T00:00:00.000Z' },
    ])).toEqual([linkDecision]);
    expect(useDecisionsModule.agentRequestDecisions([
      { ...base, kind: 'secret', name: 'OPENAI_API_KEY', prompt: 'The key for the eval run', expiresAt: '2026-11-04T00:10:00.000Z' },
    ])).toEqual([decision]);
  });
});

describe('agentRequestElsewhereText (D10)', () => {
  it('names the machine for a known label', () => {
    expect(agentRequestElsewhereText('secret', 'desk')).toBe(
      "Answer this on desk's own dashboard. A secret can be typed only in a browser on desk itself, so it never crosses the network.",
    );
    expect(agentRequestElsewhereText('machine-link', 'desk')).toBe(
      "Answer this on desk's own dashboard. Machines can be linked only from a browser on desk itself.",
    );
  });

  it('falls back to a generic phrase when the label is unknown', () => {
    expect(agentRequestElsewhereText('secret', null)).toBe(
      'Answer this in a browser on the machine that runs this dashboard. A secret can be typed only there, so it never crosses the network.',
    );
    expect(agentRequestElsewhereText('machine-link', undefined)).toBe(
      'Answer this in a browser on the machine that runs this dashboard. Machines can be linked only from there.',
    );
  });
});
