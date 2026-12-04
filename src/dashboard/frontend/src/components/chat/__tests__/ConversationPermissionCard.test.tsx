/**
 * PAN-6014 — a conversation's pending permission prompt is answered from a
 * card inside its conversation view: a short, whole prompt inline with
 * one-click answers, anything else only through the terminal.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const respondToTerminalPermission = vi.hoisted(() => vi.fn());
// The feed the card's refetch reads: whatever the test last set.
const feed = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../../lib/terminalPermissionAnswer', () => ({ respondToTerminalPermission }));
vi.mock('../../../lib/useDecisions', () => ({ fetchConversationPendingInput: () => Promise.resolve(feed.rows) }));
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

import { ConversationPermissionCard } from '../ConversationPermissionCard';
import { usePermissionDismissals } from '../../../lib/permissionDismissals';
import type { TerminalPendingPermission } from '../../../lib/permissionPromptView';
import type { ConversationPendingInputRow } from '../../../lib/useDecisions';

const NAME = '20260927-3978';

const SHORT: TerminalPendingPermission = {
  signature: 'Bash command::touch::1:Yes|2:Yes, and always allow|3:No',
  answerable: true,
  agentLabel: 'Main agent',
  agentKey: 'main',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: null,
  detailLines: ['ls -la src/lib', 'List the lib directory'],
  reason: null,
  options: [
    { choice: 'allow-once', label: 'Yes' },
    { choice: 'allow-always', label: 'Yes, and always allow access to /tmp from this project' },
    { choice: 'deny', label: 'No' },
  ],
  since: '2026-09-27T15:32:21.000Z',
};

const DANGEROUS_RM: TerminalPendingPermission = {
  ...SHORT,
  signature: 'Bash command · from the general-purpose agent::rm::1:Yes|2:No',
  agentLabel: 'Subagent: Research Orca onboarding flow',
  detailLines: ['Q=$(pwd)/queue; rm -f "$Q"/*', 'Clear scratch queue files'],
  reason: 'Dangerous rm operation on possibly-empty variable path: "$Q"/*',
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }],
};

let queryClient: QueryClient;

function setFeed(pendingPermission?: TerminalPendingPermission) {
  const rows: ConversationPendingInputRow[] = [{ name: NAME, title: 'Orca study', ...(pendingPermission ? { pendingPermission } : {}) }];
  feed.rows = rows;
  act(() => { queryClient.setQueryData(['conv-ask-user-question'], rows); });
}

function renderCard(onOpenTerminal?: () => void) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ConversationPermissionCard conversationName={NAME} {...(onOpenTerminal ? { onOpenTerminal } : {})} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  usePermissionDismissals.setState({ keys: new Set() });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  respondToTerminalPermission.mockReset();
});

describe('ConversationPermissionCard', () => {
  it('renders nothing when the conversation has no pending permission', () => {
    setFeed();
    renderCard();
    expect(screen.queryByTestId('conversation-permission-card')).toBeNull();
  });

  it('shows a short prompt inline with its command and one-click answers', () => {
    setFeed(SHORT);
    renderCard(vi.fn());
    const card = screen.getByTestId('conversation-permission-card');
    expect(card).toHaveAttribute('data-permission-view', 'inline');
    expect(screen.getByText('Main agent · Bash')).toBeInTheDocument();
    expect(screen.getByText(/ls -la src\/lib\s+List the lib directory/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow always' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
  });

  it('hides Allow always for a 2-option prompt', () => {
    setFeed({ ...SHORT, options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }] });
    renderCard();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow always' })).toBeNull();
  });

  it('sends a safety-warning prompt to the terminal instead of rendering its parse', () => {
    setFeed(DANGEROUS_RM);
    const onOpenTerminal = vi.fn();
    renderCard(onOpenTerminal);
    expect(screen.getByTestId('conversation-permission-card')).toHaveAttribute('data-permission-view', 'terminal');
    expect(screen.getByText(/needs a careful read/)).toBeInTheDocument();
    expect(screen.queryByText(/rm -f/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal' }));
    expect(onOpenTerminal).toHaveBeenCalled();
  });

  it('shows no answer buttons for a terminal prompt where no terminal can be opened (the phone)', () => {
    setFeed(DANGEROUS_RM);
    renderCard();
    expect(screen.getByTestId('conversation-permission-card')).toHaveAttribute('data-permission-view', 'terminal');
    expect(screen.getByText(/Answer it from the dashboard on a computer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open terminal' })).toBeNull();
  });

  it('shows the pane lines, never the hook preview', () => {
    setFeed({ ...SHORT, inputPreview: 'ls -la src/l' });
    renderCard();
    expect(screen.getByText(/ls -la src\/lib\s+List the lib directory/)).toBeInTheDocument();
  });

  it('a prompt that is not on screen says so and offers only the terminal', () => {
    setFeed({ ...SHORT, answerable: false, signature: null, options: [] });
    renderCard(vi.fn());
    expect(screen.getByText(/isn't on the terminal screen/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open terminal' })).toBeInTheDocument();
  });

  it('lets a stale hook-only prompt be dismissed', () => {
    setFeed({ ...SHORT, answerable: false, signature: null, options: [] });
    renderCard(vi.fn());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('conversation-permission-card')).toBeNull();
  });

  it('never offers Dismiss for a prompt on screen', () => {
    setFeed(SHORT);
    renderCard(vi.fn());
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('Deny posts choice deny with the signature', async () => {
    respondToTerminalPermission.mockResolvedValue({ ok: true, status: 200 });
    setFeed(SHORT);
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(respondToTerminalPermission).toHaveBeenCalledWith(NAME, SHORT.signature, 'deny'));
  });

  it('stays in Confirming… until the feed drops the answered prompt', async () => {
    respondToTerminalPermission.mockResolvedValue({ ok: true, status: 200 });
    setFeed(SHORT);
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(screen.getByText('Confirming…')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();

    setFeed(SHORT);
    expect(screen.getByText('Confirming…')).toBeInTheDocument();

    setFeed();
    await waitFor(() => expect(screen.queryByTestId('conversation-permission-card')).toBeNull());
  });

  it('does not confirm when the prompt changed on screen', async () => {
    respondToTerminalPermission.mockResolvedValue({ ok: false, status: 409, code: 'prompt-changed' });
    setFeed(SHORT);
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(respondToTerminalPermission).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deny' })).not.toBeDisabled());
    expect(screen.queryByText('Confirming…')).toBeNull();
  });
});
