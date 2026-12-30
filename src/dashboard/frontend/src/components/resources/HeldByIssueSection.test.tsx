import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldAgent, HeldIssue, HeldResources } from '../../types';
import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { HeldByIssueSection } from './HeldByIssueSection';

const openIssue = vi.fn();


function agent(overrides: Partial<HeldAgent> & { paneId: string }): HeldAgent {
  return {
    agentId: `agent-${overrides.paneId}`,
    issueId: 'PAN-1',
    role: 'work',
    state: 'working',
    model: 'claude-opus-5',
    harness: 'claude-code',
    workspace: '/home/u/p/workspaces/feature-pan-1',
    lastActivity: null,
    memoryBytes: 512_000_000,
    conversation: null,
    ...overrides,
  };
}

function issue(overrides: Partial<HeldIssue> & { issueId: string }): HeldIssue {
  return {
    title: null,
    liveAgents: [],
    finishedCount: 0,
    finishedMemoryBytes: 0,
    paneCount: 0,
    stack: null,
    flyMachine: null,
    workspacePath: null,
    remoteAgents: [],
    memoryBytes: 0,
    usdPerHour: null,
    ...overrides,
  };
}

function held(issues: HeldIssue[], liveAgentCount = 1): HeldResources {
  return { issues, conversations: [], finished: [], unmanagedPanes: [], liveAgentCount };
}

const pan1 = issue({
  issueId: 'PAN-1',
  title: 'Paid band',
  liveAgents: [agent({ paneId: 'w1:p1' })],
  finishedCount: 2,
  finishedMemoryBytes: 781_000_000,
  stack: { composeProject: 'feature-pan-1', running: 3, total: 4 },
  workspacePath: '/home/u/p/workspaces/feature-pan-1',
  memoryBytes: 512_000_000,
});

describe('HeldByIssueSection (PAN-5840)', () => {
  let unregister = () => {};
  beforeEach(() => {
    unregister = registerDrawerHost();
    useDashboardStore.setState({ openIssue });
  });
  afterEach(() => { unregister(); openIssue.mockClear(); });

  it('summarises with liveAgentCount and words the Agents cell by role and state', () => {
    render(<HeldByIssueSection held={held([pan1], 3)} filter="" />);
    expect(screen.getByText('1 issue holds 3 live agents using 512 MB of RAM. Each agent is counted once.')).toBeTruthy();
    expect(screen.getByText('work · working')).toBeTruthy();
    expect(screen.getByText('2 finished · 781 MB under Finished')).toBeTruthy();
    expect(screen.getByText('3 of 4')).toBeTruthy();
  });

  it('counts roles and reports a blocked agent as waiting on you', () => {
    const row = issue({
      issueId: 'PAN-2',
      liveAgents: [agent({ paneId: 'a' }), agent({ paneId: 'b', role: 'review' }), agent({ paneId: 'c', role: 'review', state: 'blocked' })],
      remoteAgents: [{ agentId: 'agent-pan-2', model: 'claude-opus-5', status: 'running' }],
    });
    render(<HeldByIssueSection held={held([row])} filter="" />);
    expect(screen.getByText('work, 2 review, work (remote) · 1 waiting on you')).toBeTruthy();
  });

  it('never shows a pane id, and has no checkbox or Release everything button', () => {
    const { container } = render(<HeldByIssueSection held={held([pan1])} filter="" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show what PAN-1 holds' }));
    const texts = [...container.querySelectorAll('*')].map((el) => el.textContent?.trim());
    expect(texts).not.toContain('w1:p1');
    expect(container.textContent).not.toContain('w1:p1');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /release everything/i })).toBeNull();
  });

  it('shows 10 rows, then all 12 after Show all 12', () => {
    const rows = Array.from({ length: 12 }, (_, index) => issue({ issueId: `PAN-${100 + index}` }));
    render(<HeldByIssueSection held={held(rows)} filter="" />);
    expect(screen.getAllByRole('button', { name: /^Show what PAN-/ })).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(screen.getAllByRole('button', { name: /^Show what PAN-/ })).toHaveLength(12);
    expect(screen.getByRole('button', { name: 'Show the top 10' })).toBeTruthy();
  });

  it('expands a row to its stack and workspace, and Terminal opens the agent pane', () => {
    const onOpenTerminal = vi.fn();
    render(<HeldByIssueSection held={held([pan1])} filter="" onOpenTerminal={onOpenTerminal} />);
    const toggle = screen.getByRole('button', { name: 'Show what PAN-1 holds' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('· 3 of 4 containers running', { exact: false })).toBeTruthy();
    expect(screen.getByText('/home/u/p/workspaces/feature-pan-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(onOpenTerminal).toHaveBeenCalledWith('w1:p1');
  });

  // PAN-5845 WI-8: Stop on a live agent line opens the resource action dialog.
  it('sends Stop on a live review agent line as agent-stop for its pane, and offers no Stop for a remote agent', () => {
    const onAction = vi.fn();
    const row = issue({
      issueId: 'PAN-2',
      liveAgents: [agent({ paneId: 'w2:p2', issueId: 'PAN-2', role: 'review', state: 'idle' })],
      remoteAgents: [{ agentId: 'agent-pan-2', model: 'claude-opus-5', status: 'running' }],
    });
    render(<HeldByIssueSection held={held([row])} filter="" onAction={onAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show what PAN-2 holds' }));
    const stops = screen.getAllByRole('button', { name: 'Stop' });
    expect(stops).toHaveLength(1);
    fireEvent.click(stops[0]!);
    expect(onAction).toHaveBeenCalledWith([{ action: 'agent-stop', target: 'w2:p2' }]);
    const remoteLine = screen.getByText('work (remote) · running').parentElement;
    expect(remoteLine?.querySelector('button')).toBeNull();
  });

  it('opens the issue from its id and filters rows by title', () => {
    const other = issue({ issueId: 'PAN-3', title: 'Other work' });
    render(<HeldByIssueSection held={held([pan1, other])} filter="paid band" />);
    expect(screen.queryByRole('button', { name: 'PAN-3' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'PAN-1' }));
    expect(openIssue).toHaveBeenCalledWith('PAN-1', undefined, undefined, undefined);
  });

  it('labels its column headers in the body sans face and keeps issue IDs in mono-ui (PAN-5929)', () => {
    render(<HeldByIssueSection held={held([pan1])} filter="" />);
    const header = screen.getByRole('columnheader', { name: 'Issue' }).parentElement;
    expect(header).not.toHaveClass('font-mono-ui');
    expect(header?.className).not.toContain('DM_Mono');
    expect(screen.getByRole('button', { name: 'PAN-1' })).toHaveClass('font-mono-ui');
  });

  it('shows a quiet line when no issue holds anything', () => {
    render(<HeldByIssueSection held={held([], 0)} filter="" />);
    expect(screen.getByText('No issue holds anything on this machine.')).toBeTruthy();
  });
});
