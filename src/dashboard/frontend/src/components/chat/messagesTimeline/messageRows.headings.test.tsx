/** PAN-8432: a screen reader steps from message to message by heading. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../chat-types';
import { ConversationHeadingLevel } from '../headingLevels';
import { AssistantMessageRow, UserMessageRow } from './messageRows';

const message = (over: Partial<ChatMessage>): ChatMessage => ({ id: 'm1', role: 'user', text: 'Hello', createdAt: '2027-01-01T00:00:00Z', ...over });
const show = (row: ReactNode, level?: number) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {level === undefined ? row : <ConversationHeadingLevel.Provider value={level}>{row}</ConversationHeadingLevel.Provider>}
  </QueryClientProvider>,
);
const answer = (text: string) => <AssistantMessageRow message={message({ role: 'assistant', text })} isStreaming={false} />;

describe('the heading of a message (PAN-8432)', () => {
  it.each<[string, Partial<ChatMessage>]>([
    ['sent', {}],
    ['held', { deliveryState: 'held', heldAt: 1 }],
    ['to a subagent', { deliveryState: 'subagent', deliveredToSubagent: { agentId: 'a', description: 'Search' } }],
    ['first', { deliveryState: 'first-message', firstMessage: { conversationName: 'c', status: 'starting' } }],
  ])('is "You", one below the title, for a message of the user: %s', (_state, over) => {
    show(<UserMessageRow message={message(over)} />);
    const heading = screen.getByRole('heading', { level: 3, name: 'You' });
    expect(heading).toHaveClass('sr-only', 'select-none');
    expect(heading.parentElement).toHaveClass('relative');
    expect(screen.getAllByRole('heading')).toHaveLength(1);
  });

  it('is "Agent" for an answer, and the headings in the answer stand below it', () => {
    show(answer('# Result\n\n### Detail'));
    expect(screen.getByRole('heading', { level: 3, name: 'Agent' }).parentElement).toHaveClass('relative');
    expect(screen.getByRole('heading', { level: 4, name: 'Result' }).tagName).toBe('H1');
    expect(screen.getByRole('heading', { level: 5, name: 'Detail' }).tagName).toBe('H3');
  });

  it('follows the title on the phone, where the title is the h1', () => {
    show(answer('## Result'), 1);
    expect(screen.getByRole('heading', { level: 2, name: 'Agent' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Result' })).toBeInTheDocument();
  });

  it('is absent on a slash command', () => {
    show(<UserMessageRow message={message({ text: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' })} />);
    expect(screen.queryByRole('heading', { name: 'You' })).toBeNull();
  });
});
