import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Conversation } from '../conversation-types';
import { ProjectNode, type ProjectFeature } from './ProjectNode';
import type { SessionNode as SessionNodeType } from '@overdeck/contracts';
import { reloadLeftLists } from '../../../lib/leftLists';
import { useDashboardStore } from '../../../lib/store';

vi.mock('./FeatureItem', () => ({
  FeatureItem: ({ feature }: { feature: ProjectFeature }) => <div data-testid={`feature-${feature.issueId}`}>{feature.issueId}</div>,
  sessionMatchesFilter: (session: SessionNodeType, filter: 'all' | 'alive' | 'failed') => {
    if (filter === 'all') return true;
    if (filter === 'alive') return session.presence === 'active' || session.presence === 'idle' || session.presence === 'suspended';
    const status = (session.status || '').toLowerCase();
    return status.includes('fail') || status.includes('error') || status.includes('stuck');
  },
}));

function makeSession(overrides?: Partial<SessionNodeType>): SessionNodeType {
  return {
    type: 'work',
    sessionId: 'agent-pan-854',
    model: 'claude-sonnet-4-6',
    startedAt: new Date().toISOString(),
    duration: 120,
    status: 'running',
    presence: 'active',
    ...overrides,
  };
}

function makeFeature(issueId: string, sessions?: SessionNodeType[]): ProjectFeature {
  return {
    issueId,
    title: issueId,
    projectName: 'overdeck',
    branch: `feature/${issueId.toLowerCase()}`,
    status: 'running',
    stateLabel: 'In Progress',
    agentStatus: 'active',
    hasPlanning: true,
    hasPrd: true,
    hasState: true,
    isShadow: false,
    sessions,
  };
}

type State = Parameters<typeof useDashboardStore.setState>[0];
const derive = (states: Record<string, Record<string, unknown>>) => useDashboardStore.setState({
  derivedIssueStateByIssueId: Object.fromEntries(Object.entries(states).map(([issueId, state]) => [issueId, { issueId, ...state }])),
} as unknown as State);

const ended = makeSession({ presence: 'ended', status: 'stopped' });
/** PAN-1 needs a person, PAN-2 works, PAN-3 rests, PAN-4 is merged, PAN-5 is merged and held for a person. */
const FEATURES = [
  makeFeature('PAN-1'), makeFeature('PAN-2', [makeSession()]), makeFeature('PAN-3', [ended]), makeFeature('PAN-4'), makeFeature('PAN-5'),
];
const STATES = {
  'PAN-1': { state: 'working', attention: 'needs-you' },
  'PAN-2': { state: 'working' },
  'PAN-3': { state: 'in-review' },
  'PAN-4': { state: 'merged' },
  'PAN-5': { state: 'merged', closeOut: { status: 'held', reason: 'unmerged commits', needsYou: true } },
};

function show(props: Partial<ComponentProps<typeof ProjectNode>> = {}, conversations: Array<Partial<Conversation>> = []) {
  const client = new QueryClient();
  client.setQueryData(['conversations'], conversations);
  return render(
    <QueryClientProvider client={client}><ProjectNode name="overdeck" features={FEATURES} selectedFeature={null} onSelectFeature={() => {}} onOpenIssueTab={() => {}} {...props}>
      <div data-testid="after" />
    </ProjectNode></QueryClientProvider>,
  );
}
const listed = () => screen.queryAllByTestId(/^feature-/).map((row) => row.textContent);

describe('ProjectNode (PAN-7480 WI-4)', () => {
  beforeEach(() => {
    localStorage.clear();
    reloadLeftLists();
    derive(STATES);
  });
  afterEach(() => {
    cleanup();
    derive({});
  });

  it('does not say "No open issues" while the tickets of the project are read (PAN-7690)', () => {
    useDashboardStore.setState({ ticketsBeingRead: [{ repository: 'acme/shop', prefix: 'SHOP', projectKeys: ['shop'], read: 300, total: 450 }] });
    try {
      show({ features: [], projectKey: 'shop' });
      expect(screen.getByText('Nothing here yet. 300 of 450 tickets read.')).toBeInTheDocument();
      cleanup();
      show({ features: [], projectKey: 'overdeck' });
      expect(screen.getByText('No open issues')).toBeInTheDocument();
    } finally {
      useDashboardStore.setState({ ticketsBeingRead: [] });
    }
  });

  it('lists the open issues, then one closed line for the merged ones, then what follows', () => {
    show();
    expect(listed()).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-5']);
    const line = screen.getByRole('button', { name: 'Merged, nothing to do, 1' });
    expect(line).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(line);
    expect(line).toHaveAttribute('aria-expanded', 'true');
    expect(listed()).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-5', 'PAN-4']);
    expect(line.compareDocumentPosition(screen.getByTestId('feature-PAN-4')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('feature-PAN-4').compareDocumentPosition(screen.getByTestId('after')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('orders the open rows and the merged ones by their moments (PAN-7616)', () => {
    const since = (step: string, from: number | null) => ({ times: { spans: [{ step, from }] } });
    const features = [...FEATURES, makeFeature('PAN-6')];
    derive({
      'PAN-1': { state: 'working', ...since('build', 300) }, 'PAN-2': { state: 'working', ...since('build', null) }, 'PAN-3': { state: 'in-review', ...since('review', 100) },
      'PAN-4': { state: 'merged', ...since('closing', 500) }, 'PAN-5': { ...STATES['PAN-5'], ...since('closing', 200) }, 'PAN-6': { state: 'merged', ...since('closing', 400) },
    });
    useDashboardStore.setState({ issuesRaw: [1, 2, 3, 4, 5, 6].map((n) => ({ identifier: `PAN-${n}`, createdAt: new Date([0, 60, 10, 50, 20, 30, 40][n]! * 1000).toISOString() })) } as unknown as State);
    fireEvent.click((show({ features, sort: 'state' }), screen.getByTestId('issues-merged')));
    expect(listed()).toEqual(['PAN-3', 'PAN-5', 'PAN-1', 'PAN-2', 'PAN-6', 'PAN-4']);
    cleanup();
    show({ features, sort: 'open' });
    expect(listed()).toEqual(['PAN-2', 'PAN-5', 'PAN-3', 'PAN-1', 'PAN-4', 'PAN-6']);
    cleanup();
    show({ features, sort: 'newest' });
    expect(listed()).toEqual(['PAN-1', 'PAN-3', 'PAN-5', 'PAN-2', 'PAN-6', 'PAN-4']);
    useDashboardStore.setState({ issuesRaw: [] } as unknown as State);
  });

  it('orders by the time that each row shows: a waiting conversation counts from its last turn (PAN-7647)', () => {
    const hour = 60 * 60_000;
    const now = Date.now();
    const step = (name: string, hoursAgo: number) => ({ times: { spans: [{ step: name, from: now - hoursAgo * hour }] } });
    derive({ 'PAN-1': { state: 'planned', ...step('start', 99) }, 'PAN-2': { state: 'planned', ...step('start', 9) }, 'PAN-3': { state: 'planned', ...step('start', 50) }, 'PAN-4': { state: 'in-review', ...step('review', 5) } });
    const features = [1, 2, 3, 4].map((n) => makeFeature(`PAN-${n}`)).map((feature) => ({ ...feature, agentStatus: null }));
    const on = (issueId: string) => ({ issueId, at: new Date(now - 2 * hour).toISOString(), by: 'commits' as const });
    const conversation = { id: 1, name: 'c1', status: 'active' as const, sessionAlive: true, isWorking: false, lastActivityAt: new Date(now - 2 * hour).toISOString() };
    // It waits on PAN-1 since 2 hours, and it left PAN-3 at a moment nobody knows.
    const conversations = [{ ...conversation, workedIssues: [on('PAN-1'), on('PAN-3')] }];
    show({ features, sort: 'state' }, conversations);
    expect(listed()).toEqual(['PAN-2', 'PAN-4', 'PAN-1', 'PAN-3']);
    cleanup();
    show({ features, sort: 'state', agentsPending: true }, conversations);
    expect(listed()).toEqual(['PAN-1', 'PAN-3', 'PAN-2', 'PAN-4']);
  });

  it('orders by the open time of its own list while the store has no issues (PAN-7647)', () => {
    const features = [2, 3, 1].map((n) => ({ ...makeFeature(`PAN-${n}`), createdAt: new Date(n * 1000).toISOString() }));
    show({ features, sort: 'open' });
    expect(listed()).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);
    cleanup();
    show({ features, sort: 'newest' });
    expect(listed()).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
  });

  it('remembers the open line, and has none without a merged issue', () => {
    const view = show();
    fireEvent.click(screen.getByTestId('issues-merged'));
    view.unmount();
    reloadLeftLists();
    show();
    expect(screen.getByTestId('issues-merged')).toHaveAttribute('aria-expanded', 'true');
    cleanup();
    show({ features: FEATURES.slice(0, 3) });
    expect(screen.queryByTestId('issues-merged')).not.toBeInTheDocument();
  });

  it.each([
    ['needs-you', ['PAN-1', 'PAN-5']],
    ['working', ['PAN-2']],
  ] as const)('"%s" shows only those issues, and neither the merged line nor what follows', (filter, expected) => {
    show({ show: filter });
    expect(listed()).toEqual(expected);
    expect(screen.queryByTestId('issues-merged')).not.toBeInTheDocument();
    expect(screen.queryByTestId('after')).not.toBeInTheDocument();
  });

  it.each([
    [{ show: 'needs-you' as const }, 'No issue needs you'],
    [{ show: 'working' as const }, 'No agent works on an issue'],
    [{ filter: 'alive' as const }, 'No open issue has an agent that is alive'],
    [{ filter: 'failed' as const }, 'No open issue has a failed agent'],
    [{}, 'No open issues'],
  ])('says so when %o finds nothing', (filters, words) => {
    show({ features: [FEATURES[3]!], ...filters });
    expect(screen.getByTestId('issues-empty')).toHaveTextContent(words);
  });

  it.each([
    [{ show: 'needs-you' as const }, 'PAN-3', ['PAN-1', 'PAN-3', 'PAN-5']],
    [{ show: 'working' as const }, 'PAN-4', ['PAN-2', 'PAN-4']],
    [{ filter: 'failed' as const }, 'PAN-1', ['PAN-1']],
    [{}, 'PAN-4', ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-5', 'PAN-4']],
  ])('always lists the selected issue under %o', (filters, selectedFeature, expected) => {
    show({ ...filters, selectedFeature });
    expect(listed()).toEqual(expected);
  });

  it('"working" lists the issue that a conversation builds, not one whose conversation waits (PAN-7562)', () => {
    const conversation = (id: number, issueId: string, isWorking: boolean) => ({
      id, name: `c${id}`, status: 'active' as const, sessionAlive: true, isWorking, workedIssues: [{ issueId, at: '2026-12-27T08:00:00.000Z', by: 'commits' as const }],
    });
    show({ show: 'working' }, [conversation(1, 'PAN-3', true), conversation(2, 'PAN-1', false)]);
    expect(listed()).toEqual(['PAN-2', 'PAN-3']);
  });

  it('shows only issues with a live agent, or with a failed one', () => {
    const features = [makeFeature('PAN-2', [makeSession()]), makeFeature('PAN-3', [makeSession({ presence: 'ended', status: 'error' })])];
    show({ features, filter: 'alive' });
    expect(listed()).toEqual(['PAN-2']);
    cleanup();
    show({ features, filter: 'failed' });
    expect(listed()).toEqual(['PAN-3']);
  });
});
