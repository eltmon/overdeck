import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { UsageSessionRow } from '../../usageTypes';
import { RecentSessions } from '../RecentSessions';

// PAN-6056 WI-21: recent sessions link to their issue or conversation.

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

function session(over: Partial<UsageSessionRow>): UsageSessionRow {
  return {
    sessionId: 's', lastTs: Date.parse('2026-12-05T10:00:00Z'), issueId: 'UNKNOWN', agentId: 'unattributed', project: 'overdeck',
    topModel: 'claude-sonnet-4-6', events: 3, input: 100, output: 10, cacheRead: 0, cost: 1.5, planShare: 0, ...over,
  };
}

function show(rows: UsageSessionRow[]) {
  const client = new QueryClient();
  client.setQueryData(['conversations'], [{ name: 'research', tmuxSession: 'conv-research' }]);
  render(<QueryClientProvider client={client}><RecentSessions sessions={rows} /></QueryClientProvider>);
}

describe('RecentSessions', () => {
  it('links an issue row, a known conversation row, and leaves the rest unlinked', () => {
    show([
      session({ sessionId: 'a', issueId: 'PAN-5', agentId: 'agent-pan-5' }),
      session({ sessionId: 'b', agentId: 'conv-research' }),
      session({ sessionId: 'c', agentId: 'conv-gone' }),
    ]);
    expect(screen.getByTestId('session-a').getAttribute('data-link')).toBe('issue');
    expect(screen.getByTestId('session-b').getAttribute('data-link')).toBe('conversation');
    expect(screen.getByTestId('session-c').tagName).toBe('DIV');

    expect(screen.getByTestId('session-a')).toHaveAttribute('href', '/issues/PAN-5');
    fireEvent.click(screen.getByTestId('session-a'));
    expect(window.location.pathname).toBe('/issues/PAN-5');
    fireEvent.click(screen.getByTestId('session-b'));
    expect(window.location.pathname).toBe('/conv/research');
  });
});
