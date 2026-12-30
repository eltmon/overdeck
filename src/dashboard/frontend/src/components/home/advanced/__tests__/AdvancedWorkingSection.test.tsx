/** PAN-6033 WI-14 — Advanced Working now: expandable rows, Terminal, Paused, other rollups. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot, MemoryObservation, MemoryStatus } from '@overdeck/contracts';
import type { AgentsWorking } from '../../../../lib/selectors/agentsWorking';
import { captureNavigation, d, makeActions } from './fixtures';
import { AdvancedWorkingSection } from '../AdvancedWorkingSection';
import type { WorkspaceRollup } from '../workspaceRollups';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./fixtures').makeActions> }));
vi.mock('../../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

let nav: ReturnType<typeof captureNavigation> | null = null;
afterEach(() => {
  nav?.restore();
  nav = null;
  cleanup();
});

const NOW = Date.parse('2026-12-04T12:00:00Z');

const NONE: AgentsWorking = { count: 0, byRole: { planning: 0, building: 0, review: 0, test: 0, conversation: 0, other: 0 }, rows: [] };

function workingFor(issueId: string): AgentsWorking {
  return {
    count: 1,
    byRole: { ...NONE.byRole, building: 1 },
    rows: [{ key: `agent:agent-${issueId.toLowerCase()}`, kind: 'agent', id: `agent-${issueId.toLowerCase()}`, label: 'agent', role: 'building', issueId }],
  };
}

function observation(id: string, summary: string, minutesAgo: number): MemoryObservation {
  return { id, summary, timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(), tags: [] } as unknown as MemoryObservation;
}

function rollup(issueId: string, headline: string, observations: MemoryObservation[] = []): WorkspaceRollup {
  return {
    issue: { identifier: issueId, title: `Title ${issueId}` },
    status: { headline, summary: `${headline} summary` } as MemoryStatus,
    observations,
    stats: { commits: 0, prs: 0 },
  };
}

function renderSection(props: Partial<Parameters<typeof AdvancedWorkingSection>[0]>) {
  actions.current = makeActions();
  return render(
    <AdvancedWorkingSection
      working={NONE}
      agentsById={{}}
      issuesById={new Map()}
      rollups={new Map()}
      derivationsById={new Map()}
      trouble={[]}
      paused={[]}
      now={NOW}
      {...props}
    />,
  );
}

describe('AdvancedWorkingSection', () => {
  it('expands a working row to its rollup headline and latest observations', () => {
    renderSection({
      working: workingFor('PAN-1'),
      agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work', runtime: 'claude-code', model: 'fable-5' } },
      issuesById: new Map([['PAN-1', { title: 'Persist pending secrets' }]]),
      rollups: new Map([['PAN-1', rollup('PAN-1', 'Persisting pending requests', [
        observation('o1', 'Moved state to the event store', 10),
        observation('o2', 'Chose replay on boot', 20),
        observation('o3', 'Wired the reload path', 30),
        observation('o4', 'Oldest note', 40),
      ])]]),
    });
    const row = screen.getByTestId('advanced-working-row') as HTMLDetailsElement;
    expect(row).toHaveTextContent('work · claude-code · fable-5');
    fireEvent.click(within(row).getByText('PAN-1'));
    expect(row.open).toBe(true);
    expect(row).toHaveTextContent('Persisting pending requests');
    expect(row).toHaveTextContent('Moved state to the event store');
    expect(row).toHaveTextContent('Chose replay on boot');
    expect(row).toHaveTextContent('Wired the reload path');
    expect(row).not.toHaveTextContent('Oldest note');
  });

  it('reads 0 agents and No agents are working. when nothing works', () => {
    renderSection({});
    expect(screen.getByText('0 agents')).toBeInTheDocument();
    expect(screen.getByText('No agents are working.')).toBeInTheDocument();
  });

  it('Terminal opens the agent terminal tab', () => {
    nav = captureNavigation();
    renderSection({ working: workingFor('PAN-1') });
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(nav.paths).toEqual(['/issues/PAN-1?tab=terminal&agent=agent-pan-1']);
  });

  it('lists paused agents with Resume', () => {
    const paused: AgentSnapshot[] = [
      { id: 'agent-pan-2', issueId: 'PAN-2', status: 'stopped', paused: true },
      { id: 'agent-pan-3', issueId: 'PAN-3', status: 'stopped', paused: true },
    ];
    renderSection({ paused });
    const rows = screen.getAllByTestId('advanced-paused-row');
    expect(rows).toHaveLength(2);
    expect(screen.getByText(/2 paused/)).toBeInTheDocument();
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Resume' }));
    expect(actions.current.unpause.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-2' });
  });

  it('lists rollups of issues with no row under Other workspace status', () => {
    renderSection({
      working: workingFor('PAN-1'),
      rollups: new Map([
        ['PAN-1', rollup('PAN-1', 'Working rollup')],
        ['PAN-7', rollup('PAN-7', 'Waiting on a decision about caching')],
      ]),
    });
    expect(screen.getByText('Other workspace status')).toBeInTheDocument();
    const rows = screen.getAllByTestId('advanced-rollup-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('PAN-7');
    expect(rows[0]).toHaveTextContent('Waiting on a decision about caching');
  });

  it('marks a working row that hit a problem and offers Recover', () => {
    renderSection({ working: workingFor('PAN-1'), derivationsById: new Map([['pan-1', d('PAN-1')]]), trouble: [{ derivation: d('PAN-1'), kind: 'stuck' }] });
    const row = screen.getByTestId('advanced-working-row');
    expect(row).toHaveTextContent('Building · Hit a problem');
    expect(screen.queryByTestId('advanced-trouble-row')).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Recover' }));
    expect(actions.current.recover.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-1' });
  });

  it('a problems row with no working agent tells the agent to fix them', () => {
    renderSection({ trouble: [{ derivation: d('PAN-5'), kind: 'problems' }] });
    const row = screen.getByTestId('advanced-trouble-row');
    expect(row).toHaveTextContent('Building · Hit a problem · 3 of 6 tasks are done.');
    expect(within(row).queryByRole('button', { name: 'Recover' })).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Tell it to fix them' }));
    expect(actions.current.tell.mutate).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-pan-5' }));
  });

  it('a paused issue that also hit a problem renders only its paused row', () => {
    const paused: AgentSnapshot[] = [{ id: 'agent-pan-8', issueId: 'PAN-8', status: 'stopped', paused: true }];
    renderSection({ paused, trouble: [{ derivation: d('PAN-8'), kind: 'stuck' }] });
    expect(screen.getAllByTestId('advanced-paused-row')).toHaveLength(1);
    expect(screen.queryByTestId('advanced-trouble-row')).not.toBeInTheDocument();
  });
});
