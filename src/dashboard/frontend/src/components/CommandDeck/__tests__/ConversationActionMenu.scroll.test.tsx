import { fireEvent, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { ConversationActionMenu } from '../ConversationActionMenu';
import type { Conversation } from '../ConversationList';
import type { ConversationMutations } from '../useConversationMutations';

vi.mock('../../DialogProvider', () => ({
  useConfirm: () => vi.fn(),
}));

const conversation: Conversation = {
  id: 1,
  name: 'test-conversation',
  tmuxSession: 'conv-test-conversation',
  status: 'ended',
  cwd: '/tmp',
  issueId: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
  title: 'Test conversation',
};

const mutations = {
  isArchivePending: () => false,
  isStopPending: () => false,
  isRetitlePending: () => false,
} as unknown as ConversationMutations;

describe('ConversationActionMenu scroll dismissal (PAN-7589)', () => {
  it('stays open when another part of the page scrolls, and closes when the page scrolls', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ConversationActionMenu
          conversation={conversation}
          mutations={mutations}
          position={{ top: 0, left: 0 }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const elsewhere = document.body.appendChild(document.createElement('div'));
    fireEvent.scroll(elsewhere);
    expect(onClose).not.toHaveBeenCalled();
    elsewhere.remove();

    fireEvent.scroll(document);
    expect(onClose).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
