/**
 * PAN-7480 WI-2: the heads of the two lists — counts, dots, names and keys.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadLeftLists, setConversationFilters, useLeftLists } from '../../../lib/leftLists';
import { beginFirstAnswers, useNeedsYouPush } from '../../../lib/needsYouPush';
import { useDashboardStore } from '../../../lib/store';
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection';
import { usePlannedBacklogVisibility } from '../../../hooks/usePlannedBacklogVisibility';
import { ListHeading, ListTabs } from '../ListTabs';

const conv = (id: number, extra: Record<string, unknown> = {}) => ({
  id, name: `c${id}`, title: `c${id}`, tmuxSession: `conv-c${id}`, status: 'ended', cwd: '/p/alpha', issueId: null, createdAt: '2026-11-01T00:00:00Z',
  endedAt: null, lastAttachedAt: null, sessionAlive: false, startedBy: 'operator', ...extra,
});
const issue = (id: string, sessions: unknown[] = []) => ({ issueId: id, title: id, sessions });
const working = { sessionId: 's1', type: 'work', presence: 'active', status: 'running' };

function seed({ conversations = [] as unknown[], features = [] as unknown[], scan = undefined as string | undefined } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], [{ key: 'alpha', name: 'alpha', path: '/p/alpha', features, ...(scan ? { scan } : {}) }]);
  client.setQueryData(['session-trees', 'alpha'], []);
  client.setQueryData(['registered-projects'], [{ key: 'alpha', name: 'alpha', path: '/p/alpha' }]);
  client.setQueryData(['conversations'], conversations);
  client.setQueryData(['conv-ask-user-question'], []);
  client.setQueryData(['agent-requests'], []);
  return client;
}
const renderTabs = (data: Parameters<typeof seed>[0] = {}, selectedProject: string | null = 'alpha') =>
  render(<QueryClientProvider client={seed(data)}><ListTabs selectedProject={selectedProject} /></QueryClientProvider>);
const names = () => screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'));
const dot = (list: string) => screen.queryByTestId(`left-list-dot-${list}`);

beforeEach(() => {
  localStorage.clear();
  reloadLeftLists();
  usePlannedBacklogVisibility.setState({ showPlannedBacklog: true });
  useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useNeedsYouPush.setState({ firstAnswers: null });
  useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
});

describe('ListTabs (PAN-7480 FR-3)', () => {
  it('counts the threads in Needs you and Inbox under the Started-by filter, and all issue rows', () => {
    renderTabs({
      conversations: [
        conv(1), conv(2, { parentConversationId: 1 }), conv(3, { startedBy: 'agent' }),
        conv(4, { settledAt: '2026-11-02T00:00:00.000Z' }), conv(5, { cwd: '/p/beta' }), conv(6),
      ],
      features: [issue('ALP-1'), issue('ALP-2')],
    });
    // c2 continues c1, c3 is an agent's, c4 is settled, c5 belongs elsewhere.
    expect(names()).toEqual(['Conversations, 2', 'Issues, 2']);
    expect([dot('conversations'), dot('issues')]).toEqual([null, null]);
    cleanup();
    setConversationFilters('alpha', { origin: 'all' });
    renderTabs({ conversations: [conv(1), conv(3, { startedBy: 'agent' })] });
    expect(names()[0]).toBe('Conversations, 2');
  });

  it('has a blue dot while something works and an amber one when a person is needed, and says both', () => {
    renderTabs({ conversations: [conv(1, { sessionAlive: true, isWorking: true })], features: [issue('ALP-1', [working])] });
    expect(names()).toEqual(['Conversations, 1, 1 working', 'Issues, 1, 1 working']);
    expect(dot('conversations')).toHaveClass('bg-activity');
    expect(dot('issues')).toHaveClass('bg-activity');
    cleanup();

    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'ALP-2': { issueId: 'ALP-2', state: 'working', attention: 'needs-you' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderTabs({
      conversations: [conv(1, { sessionAlive: true, isWorking: true }), conv(2, { pendingInputCount: 1 }), conv(3, { firstMessageUnsent: true })],
      features: [issue('ALP-1', [working]), issue('ALP-2')],
    });
    expect(names()).toEqual(['Conversations, 3, 2 need you, 1 working', 'Issues, 2, 1 needs you, 1 working']);
    expect(dot('conversations')).toHaveClass('bg-state-needs-you');
    expect(dot('issues')).toHaveClass('bg-state-needs-you');
  });

  it.each([['complete', null], ['partial', { state: 'partial' as const, reading: [], failed: ['questions'] }]])('has no dot while the sources are read, and its dots when they are %s (PAN-7795)', (_state, after) => {
    beginFirstAnswers();
    renderTabs({
      conversations: [conv(1, { sessionAlive: true, isWorking: true }), conv(2, { pendingInputCount: 1 })],
      features: [issue('ALP-1', [working])],
    });
    expect(names()).toEqual(['Conversations, 2', 'Issues, 1']);
    expect([dot('conversations'), dot('issues')]).toEqual([null, null]);
    act(() => useNeedsYouPush.setState({ firstAnswers: after }));
    expect(names()).toEqual(['Conversations, 2, 1 needs you, 1 working', 'Issues, 1, 1 working']);
    expect(dot('conversations')).toHaveClass('bg-state-needs-you');
    expect(dot('issues')).toHaveClass('bg-activity');
  });

  it('shows no zero for a project that is not read yet, and no issue count in All projects or with no project', () => {
    renderTabs({ scan: 'waiting' });
    expect(screen.getByTestId('left-list-count-issues')).toHaveTextContent('–');
    cleanup();
    renderTabs({ conversations: [conv(1), conv(5, { cwd: '/p/beta' })] }, '__all-projects__');
    expect(names()).toEqual(['Conversations, 2', 'Issues']);
    cleanup();
    renderTabs({ conversations: [conv(1)] }, null);
    expect(names()).toEqual(['Conversations', 'Issues']);
  });

  it('is one tab stop; Left, Right, Home and End move and choose', () => {
    renderTabs();
    const [conversations, issues] = screen.getAllByRole('tab');
    expect([conversations!.tabIndex, issues!.tabIndex]).toEqual([0, -1]);
    conversations!.focus();
    for (const [key, target] of [['ArrowRight', issues], ['ArrowLeft', conversations], ['End', issues], ['Home', conversations], ['ArrowLeft', issues]] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(target).toHaveFocus();
      expect(target).toHaveAttribute('aria-selected', 'true');
    }
    expect([conversations!.tabIndex, issues!.tabIndex]).toEqual([-1, 0]);
    // The both-at-once button is not a tab.
    expect(screen.getByRole('tablist')).not.toContainElement(screen.getByTestId('left-lists-both'));
  });

  it('a heading has the same count, dot and name, and says whether its part is open', () => {
    useLeftLists.setState({ layout: 'both' });
    render(<QueryClientProvider client={seed({ features: [issue('ALP-1', [working])] })}><ListHeading list="issues" selectedProject="alpha" /></QueryClientProvider>);
    const heading = screen.getByRole('button', { name: 'Issues, 1, 1 working' });
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(heading);
    expect(heading).toHaveAttribute('aria-expanded', 'false');
  });

  it('asks the server for nothing', () => {
    renderTabs({ conversations: [conv(1)], features: [issue('ALP-1')] });
    expect(fetch).not.toHaveBeenCalled();
  });
});
