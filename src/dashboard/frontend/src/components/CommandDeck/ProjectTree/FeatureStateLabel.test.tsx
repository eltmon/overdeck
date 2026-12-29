/** PAN-7616: an unfolded row says its state once, and what its label, the hover card and the page say is the same. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DerivedIssueState } from '@overdeck/contracts';
import { useDashboardStore } from '../../../lib/store';
import { DialogProvider } from '../../DialogProvider';
import { IssueStateBadge } from '../../issue-view/IssueHeaderFacts';
import type { ProjectFeature } from './feature-types';
import { FeatureItem } from './FeatureItem';

vi.mock('../../shared/ModelPicker/ModelPicker', () => ({ useAvailableModels: () => ({ groups: [] }) }));

const NOW = Date.parse('2026-12-27T12:00:00Z');
const MIN = 60_000;
const PR = { url: 'u', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;
const APPROVED = { ...PR, reviewState: 'approved', approvedAtHead: true } as const;
type State = Omit<DerivedIssueState, 'issueId'>;
const inStep = (step: 'build' | 'review') => ({ times: { spans: [{ step, from: NOW - 5 * MIN }] } });

const STATES: ReadonlyArray<[words: string, state: State]> = [
  ['Parked', { state: 'parked' }],
  ['In review', { state: 'in-review', pr: PR }],
  ['In review, a test failed', { state: 'in-review', pr: { ...PR, checks: 'red' } }],
  ['Changes requested', { state: 'changes-requested', pr: PR, ...inStep('build') }],
  ['In review again', { state: 'changes-requested', pr: PR, ...inStep('review') }],
  ['Approved, 2 tests left', { state: 'in-review', pr: { ...APPROVED, checksLeft: 2 } }],
  ['Approved, a test failed', { state: 'in-review', pr: { ...APPROVED, checks: 'red' } }],
  ['Approved, waits for the merge', { state: 'ready', pr: { ...APPROVED, checks: 'green' } }],
  ['Merged, waits for a restart', { state: 'merged', closeOut: { status: 'not-live' } }],
  ['Live, closes by itself in 39 min', {
    state: 'merged', closeOut: { status: 'scheduled', closesAt: new Date(NOW + 39 * MIN).toISOString() },
    times: { spans: [{ step: 'restart', from: NOW - 9 * MIN, to: NOW - MIN }, { step: 'closing', from: NOW - MIN }] },
  }],
  ['Merged, close it yourself', { state: 'merged', closeOut: { status: 'manual' } }],
];

function show(state: State, sessions: unknown[] = []): void {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', ...state } }, agentsById: {}, backendPanesById: {}, bootstrapComplete: true,
    issuesRaw: [{ id: '1', identifier: 'PAN-1', title: 'T', status: 'In Review', state: 'in_review', priority: 0, labels: [], url: '', createdAt: new Date(NOW - 60 * MIN).toISOString(), updatedAt: new Date(NOW).toISOString() }],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const feature = { issueId: 'PAN-1', title: 'T', projectName: 'o', branch: 'b', status: 'idle', stateLabel: 'In Review', agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions } as unknown as ProjectFeature;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['conversations'], []);
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><FeatureItem feature={feature} isSelected={false} onSelect={() => {}} /><IssueStateBadge issueId="PAN-1" agents={[]} /></DialogProvider>
    </QueryClientProvider>,
  );
}

describe('the state in an unfolded row (PAN-7616)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    localStorage.clear();
    localStorage.setItem('mc-feature-expanded:PAN-1', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(STATES)('"%s": the row says it, no label repeats it, and card and page agree', (words, state) => {
    show(state);
    const line = screen.getByTestId('issue-state-words');
    expect(line.textContent).toBe(words);
    expect(screen.queryByTestId('feature-state')).toBeNull();
    expect(screen.getByTestId('feature-pipe')).toBeInTheDocument();
    fireEvent.mouseEnter(line);
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByTestId('issue-peek-state').textContent).toBe(words);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(words);
  });

  it.each(STATES.filter(([, state]) => state.state !== 'merged'))('"%s": is the hover text when the row says "Needs you", and no second word (PAN-8028)', (words, state) => {
    show({ ...state, attention: 'needs-you' });
    expect(screen.getByTestId('issue-state-words')).toHaveTextContent(/^Needs you$/);
    expect(screen.getByTestId('issue-state-words').firstElementChild).toHaveAttribute('title', words);
    expect(screen.queryByTestId('feature-state')).toBeNull();
  });

  it.each(['planned', 'backlog'] as const)('says "Planning" while a planner works on an issue that is still "%s"', (name) => {
    show({ state: name }, [{ type: 'planning', sessionId: 'p', model: 'claude-sonnet-5', startedAt: new Date(NOW - MIN).toISOString(), presence: 'active', status: 'running', duration: 60 }]);
    const line = screen.getByTestId('issue-state-words');
    expect(line.textContent).toBe('Planning');
    expect(screen.queryByTestId('feature-state')).toBeNull();
  });

  it('keeps the label for what the row does not say', () => {
    show({ state: 'planned', workStart: { status: 'not-started' } } as State);
    expect(screen.getByTestId('issue-state-words').textContent).toBe('Planned, not started');
    expect(screen.getByTestId('feature-state').textContent).toBe('Work agent not started');
  });
});
