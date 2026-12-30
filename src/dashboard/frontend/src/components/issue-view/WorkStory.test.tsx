/**
 * PAN-3090, PAN-8026 — the whole story of the work, as the tab Conversation shows it under "Short": the prompt as one
 * line, prose that folds, and tool calls as one-line actions.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentToConversation, type SessionAgent } from '../../lib/agentConversation';
import { WorkStory } from './WorkStory';

// The WS stream needs a live transport; tests run the HTTP-poll path only.
vi.mock('../chat/useConversationMessagesStream', () => ({
  conversationMessagesQueryKey: (name: string) => ['conversation-messages', name] as const,
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
  shouldStreamConversationMessages: () => false,
}));

const KICKOFF = '# Working on Issue: PAN-1\n\n## Per-Issue Record\n\n```json\n{ "decisions": [] }\n```';
const AGENT: SessionAgent = { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'running', startedAt: '2026-07-25T10:00:00Z', model: 'claude-opus-5', harness: 'claude-code' };

let streaming: boolean;

function renderStory() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkStory conversation={agentToConversation(AGENT)} agentId={AGENT.id} issueTitle="Set up PostHog product analytics" />
    </QueryClientProvider>,
  );
}

describe('WorkStory without a limit', () => {
  beforeEach(() => {
    streaming = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/api/agents/agent-pan-1/conversation')
      ? Response.json({
        streaming,
        messages: [
          { id: 'u1', role: 'user', text: KICKOFF, createdAt: '2026-07-25T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: `I will read the code first. ${'More detail here. '.repeat(30)}`, createdAt: '2026-07-25T10:02:00Z' },
        ],
        workLog: [
          { id: 'w1', createdAt: '2026-07-25T10:01:00Z', label: 'Edited', tone: 'tool', changedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
          { id: 'w2', createdAt: '2026-07-25T10:03:00Z', label: 'Ran', tone: 'error', command: 'npm test' },
        ],
      })
      : Response.json({}))));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders narrative entries instead of raw message bubbles', async () => {
    renderStory();
    // The raw prompt sits behind a CLOSED disclosure; its content is in the DOM regardless of the open state.
    expect(await screen.findByText('Task started · told to set up posthog product analytics')).toBeInTheDocument();
    expect(screen.getByText('See the full instructions it was given')).toBeInTheDocument();
    expect(screen.getByText(/Per-Issue Record/).closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(/I will read the code first/)).toBeInTheDocument();
    expect(screen.getByText('Read more')).toBeInTheDocument();
    // Tool calls are one-line actions; the failure carries the only color signal.
    expect(screen.getByText('Edited src/a.ts, src/b.ts (+1 more)').className).not.toMatch(/destructive/);
    expect(screen.getByText('Ran npm test').className).toMatch(/destructive/);
    expect(screen.queryByText('Thinking')).toBeNull();
  });

  it('says at its end what the agent does right now', async () => {
    streaming = true;
    renderStory();
    expect(await screen.findByText('Thinking')).toBeInTheDocument();
  });
});
