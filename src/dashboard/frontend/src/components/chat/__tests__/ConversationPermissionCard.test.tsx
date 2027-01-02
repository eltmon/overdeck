/**
 * PAN-6195 — a conversation's pending permission prompt is answered from a
 * card inside its conversation view: every whole, signed, unclipped prompt
 * inline with its command, its reason and one-click answers; anything the
 * server could not parse in full only through the terminal.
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
const announce = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/announcer', () => ({ announce }));

import { toast } from 'sonner';
import { ConversationPermissionCard } from '../ConversationPermissionCard';
import { usePermissionDismissals } from '../../../lib/permissionDismissals';
import { useTerminalFocusRequest } from '../../../lib/terminalFocusRequest';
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

// PAN-6195: the operator's prompt — a multi-line command with Claude Code
// 2.1.336's "can't be sure" safety reason, both shown inline now.
const CARELESS_READ: TerminalPendingPermission = {
  ...SHORT,
  signature: 'Bash command · from the general-purpose agent::careless-read::1:Yes|2:No',
  agentLabel: 'Subagent: Research Orca onboarding flow',
  detailLines: [
    'while read -r f; do',
    'rm -f "$f"',
    "done < <(awk '{print $1}' list.txt)",
    'Clean up stale files from list',
  ],
  reason: "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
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
  useTerminalFocusRequest.setState({ key: null, at: 0 });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  respondToTerminalPermission.mockReset();
  vi.mocked(toast.info).mockClear();
  announce.mockClear();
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

  it('shows a reason-bearing multi-line Bash prompt inline with its warning and answers', () => {
    setFeed(CARELESS_READ);
    renderCard(vi.fn());
    const card = screen.getByTestId('conversation-permission-card');
    expect(card).toHaveAttribute('data-permission-view', 'inline');
    const command = screen.getByTestId('permission-command');
    expect(command.textContent).toBe(CARELESS_READ.detailLines.join('\n'));
    const reasonBlock = screen.getByTestId('permission-reason');
    expect(reasonBlock.textContent).toBe(CARELESS_READ.reason);
    const allowOnce = screen.getByRole('button', { name: 'Allow once' });
    const deny = screen.getByRole('button', { name: 'Deny' });
    expect(allowOnce).toBeInTheDocument();
    expect(deny).toBeInTheDocument();
    const position = reasonBlock.compareDocumentPosition(allowOnce);
    expect(Boolean(position & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it('focuses no answer button', () => {
    setFeed(SHORT);
    renderCard(vi.fn());
    const card = screen.getByTestId('conversation-permission-card');
    expect(card.contains(document.activeElement)).toBe(false);
  });

  it('shows the allow-always scope verbatim', () => {
    setFeed(SHORT);
    renderCard();
    expect(screen.getByTestId('permission-always-scope').textContent).toBe(
      `Allow always answers “${SHORT.options[1]!.label}”.`,
    );
  });

  it('refuses a changed prompt', async () => {
    respondToTerminalPermission.mockResolvedValue({ ok: false, status: 409, code: 'prompt-changed' });
    setFeed(CARELESS_READ);
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('The permission prompt changed — review it again'));
    expect(screen.queryByText('Confirming…')).toBeNull();
  });

  it('shows no answer buttons for a clipped prompt where no terminal can be opened (the phone)', () => {
    setFeed({ ...SHORT, clipped: true, header: null });
    renderCard();
    const text = screen.getByTestId('conversation-permission-card').textContent ?? '';
    expect(text).toContain('Answer it from the dashboard on a computer');
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open terminal' })).toBeNull();
  });

  it('opens the terminal for a clipped prompt and never says "on a computer"', () => {
    setFeed({ ...SHORT, clipped: true, header: null });
    const onOpenTerminal = vi.fn();
    renderCard(onOpenTerminal);
    const card = screen.getByTestId('conversation-permission-card');
    expect(card).toHaveAttribute('data-permission-view', 'terminal');
    const text = card.textContent ?? '';
    expect(text).toContain('taller than the terminal screen');
    expect(text).not.toContain('on a computer');
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(useTerminalFocusRequest.getState().key).toBe(NAME);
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

  it('shows how long the prompt has waited, and warns once it is over an hour old (PAN-7057)', async () => {
    setFeed({ ...SHORT, since: new Date(Date.now() - 22 * 3_600_000).toISOString() });
    renderCard();
    expect((await screen.findByTestId('permission-wait')).textContent).toBe('Waiting for approval, 22 h');
    expect(screen.getByTestId('permission-late').textContent).toContain('may have changed');
    act(() => setFeed({ ...SHORT, since: new Date(Date.now() - 5.5 * 60_000).toISOString() }));
    await waitFor(() => expect(screen.getByTestId('permission-wait').textContent).toBe('Waiting for approval, 5 min'));
    expect(screen.queryByTestId('permission-late')).toBeNull();
  });

  it('describes each answer by the whole command and the reason (PAN-8432)', () => {
    setFeed({ ...CARELESS_READ, options: SHORT.options });
    renderCard();
    expect(screen.getByRole('group', { name: 'Permission needed' })).toBeInTheDocument();
    for (const name of ['Allow once', 'Allow always', 'Deny']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAccessibleDescription(expect.stringContaining('rm -f "$f"'));
      expect(button).toHaveAccessibleDescription(expect.stringContaining(CARELESS_READ.reason!));
    }
  });

  it('hands a prompt to the announcer once, over several polls (PAN-8432)', async () => {
    setFeed(CARELESS_READ);
    renderCard();
    for (const header of ['second poll', 'third poll']) {
      setFeed({ ...CARELESS_READ, toolName: null, header });
      await screen.findByText(new RegExp(header));
    }
    const keys = new Set(announce.mock.calls.map(([, key]) => key));
    expect(keys.size).toBe(1);
    const [text, key] = announce.mock.calls[0]!;
    expect(text).toMatch(/^Permission needed\. Subagent: Research Orca onboarding flow · Bash: while read/);
    expect(text).toContain(CARELESS_READ.reason);
    expect(key).toContain(CARELESS_READ.since);

    setFeed({ ...CARELESS_READ, since: '2026-09-27T16:00:00.000Z' });
    await waitFor(() => expect(announce.mock.lastCall?.[1]).toContain('2026-09-27T16:00:00.000Z'));
  });
});
