import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../../CommandDeck/ConversationList';
import type { useConversationMutations } from '../../CommandDeck/useConversationMutations';
import { ConversationHeaderMenu } from '../../chat/header/ConversationHeaderMenu';
import { HomeTools } from '../../Stage/HomePane/HomeActions';
import { ProjectTeamDialogHost, useProjectTeamDialog } from './projectTeamDialog';

// PAN-2608 FR-3: both entry points open the Team dialog without navigating. The section has its own test.
vi.mock('./ProjectTeamSection', () => ({
  ProjectTeamSection: ({ projectKey, issueId }: { projectKey: string; issueId?: string | null }) => (
    <>
      <p>Team section for {projectKey}</p>
      <p>Queue issue: {issueId ?? 'none'}</p>
    </>
  ),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../DialogProvider', () => ({ useConfirm: () => vi.fn().mockResolvedValue(true) }));

function withClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      {node}
      <ProjectTeamDialogHost />
    </QueryClientProvider>
  );
}

const CONVERSATION = {
  id: 1,
  name: 'conv-1',
  tmuxSession: 'conv-1',
  status: 'active',
  cwd: '/srv/overdeck',
  issueId: 'PAN-1',
  createdAt: '2026-12-01T00:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'A conversation',
  claudeSessionId: 'session-1',
  harness: 'claude-code',
} as unknown as Conversation;

function renderMenu(opts: { projectKey: string | null; native?: boolean; onClose?: () => void }) {
  return render(
    withClient(
      <ConversationHeaderMenu
        open
        conversation={CONVERSATION}
        viewMode="conversation"
        convMutations={{ isStopPending: () => false, isArchivePending: () => false } as unknown as ReturnType<typeof useConversationMutations>}
        archivePending={false}
        onClose={opts.onClose ?? vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
        native={opts.native ?? false}
        aboutOpen={false}
        onToggleAbout={vi.fn()}
        hideToolCalls={false}
        onToggleHideToolCalls={vi.fn()}
        subagentCount={0}
        onToggleSubagents={vi.fn()}
        retitlePending={false}
        onRetitle={vi.fn()}
        projectKey={opts.projectKey}
        projectName={opts.projectKey}
      />,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
});

afterEach(() => {
  cleanup();
  act(() => useProjectTeamDialog.getState().hide());
  vi.unstubAllGlobals();
});

describe('Team dialog entry points (PAN-2608 FR-3)', () => {
  it('project Home’s Team tool opens the dialog from the keyboard, and Escape closes it', async () => {
    const user = userEvent.setup();
    render(withClient(<HomeTools title="overdeck" projectKey="overdeck" onTerminal={vi.fn()} onBrowser={vi.fn()} />));
    const button = screen.getByRole('button', { name: 'Team' });
    button.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Team · overdeck' });
    expect(dialog.textContent).toContain('Team section for overdeck');
    expect(dialog.textContent).not.toContain('Opened from');
    expect(dialog.textContent).toContain('Queue issue: none');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Home shows no Team tool without a project', () => {
    render(withClient(<HomeTools title="No project" onTerminal={vi.fn()} onBrowser={vi.fn()} />));
    expect(screen.queryByRole('button', { name: 'Team' })).toBeNull();
  });

  it('Project team… in a conversation’s ⋯ menu opens the dialog for its project and issue without navigating', async () => {
    const before = window.location.pathname;
    const onClose = vi.fn();
    renderMenu({ projectKey: 'overdeck', onClose });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Project team…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Team · overdeck' });
    expect(dialog.textContent).toContain('Opened from PAN-1');
    // AC operator-queue-panel.ac4: the issue reaches the section, which hands it to the Shared queue panel (D-13).
    expect(dialog.textContent).toContain('Queue issue: PAN-1');
    expect(onClose).toHaveBeenCalled();
    expect(window.location.pathname).toBe(before);
  });

  it('stays open after a step in the history on the same page, and closes when the page changes', async () => {
    const before = window.location.href;
    render(withClient(null));
    act(() => useProjectTeamDialog.getState().show({ projectKey: 'overdeck', issueId: null }));
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.getByRole('dialog', { name: 'Team · overdeck' })).toBeInTheDocument();
    window.history.pushState(null, '', '/settings');
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.queryByRole('dialog')).toBeNull();
    window.history.pushState(null, '', before);
  });

  it('the menu item is absent for a conversation with no project and on the phone', async () => {
    renderMenu({ projectKey: null });
    await screen.findByRole('menuitem', { name: 'Copy link' });
    expect(screen.queryByRole('menuitem', { name: 'Project team…' })).toBeNull();
    cleanup();
    renderMenu({ projectKey: 'overdeck', native: true });
    await screen.findByRole('menuitem', { name: 'Copy link' });
    expect(screen.queryByRole('menuitem', { name: 'Project team…' })).toBeNull();
  });
});
