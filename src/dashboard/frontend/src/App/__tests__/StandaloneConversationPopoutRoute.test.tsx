/**
 * PAN-6195 — the conversation popout keeps viewMode in local state, seeded
 * from ?view=, so the permission card's Open terminal (onViewModeChange) can
 * switch it to the terminal, the same as the Stage's own toggle.
 */
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useCodexAutoRetry', () => ({ useCodexAutoRetry: () => undefined }));
vi.mock('../../components/EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../../components/NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../components/chat/ConversationPanel', () => ({
  ConversationPanel: ({
    conversation, viewMode, onViewModeChange,
  }: {
    conversation: { name: string };
    viewMode: string;
    onViewModeChange?: (mode: string) => void;
  }) => (
    <div data-testid="conversation-panel" data-view-mode={viewMode}>
      {conversation.name}
      <button type="button" data-testid="mock-switch-terminal" onClick={() => onViewModeChange?.('terminal')}>
        switch to terminal
      </button>
    </div>
  ),
}));

import { StandaloneConversationPopoutRoute } from '../StandaloneRoutes';

const conversation = { id: 42, name: 'conv-42', tmuxSession: 'conv-42', status: 'active', cwd: '/repos/overdeck', sessionAlive: true };

function renderRoute() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <StandaloneConversationPopoutRoute conversationId="42" />
    </QueryClientProvider>,
  );
}

describe('StandaloneConversationPopoutRoute (PAN-6195)', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/conversations/42') {
        return { ok: true, json: async () => conversation } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  it("starts in 'conversation' and switches to 'terminal' when the mock calls onViewModeChange", async () => {
    window.history.pushState({}, '', '/popout/conversation/42');
    renderRoute();
    const panel = await screen.findByTestId('conversation-panel');
    expect(panel).toHaveAttribute('data-view-mode', 'conversation');
    screen.getByTestId('mock-switch-terminal').click();
    expect(await screen.findByTestId('conversation-panel')).toHaveAttribute('data-view-mode', 'terminal');
  });

  it('has one main area and one main heading, before and after the conversation loads (PAN-8432)', async () => {
    window.history.pushState({}, '', '/popout/conversation/42');
    renderRoute();
    expect(within(screen.getByRole('main')).getByRole('heading', { level: 1, name: 'Conversation' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1, name: 'conv-42' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it("starts in 'terminal' when ?view=terminal is set", async () => {
    window.history.pushState({}, '', '/popout/conversation/42?view=terminal');
    renderRoute();
    expect(await screen.findByTestId('conversation-panel')).toHaveAttribute('data-view-mode', 'terminal');
  });
});
