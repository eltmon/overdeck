import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HeldAgent, HeldResources, UnmanagedPane } from '../../types';

const openConversationRoute = vi.hoisted(() => vi.fn());
vi.mock('../chat/ConversationMachineBanner', () => ({ openConversationRoute }));

const { AgentGroupsSection } = await import('./AgentGroupsSection');

const NOW = Date.parse('2026-12-03T12:00:00.000Z');

function agent(overrides: Partial<HeldAgent> & { paneId: string }): HeldAgent {
  return {
    agentId: `agent-${overrides.paneId}`,
    issueId: null,
    role: 'conversation',
    state: 'idle',
    model: 'claude-opus-5',
    harness: 'claude-code',
    workspace: '/home/u/Projects/overdeck',
    lastActivity: '2026-12-03T11:00:00.000Z',
    memoryBytes: 300_000_000,
    conversation: null,
    ...overrides,
  };
}

function pane(overrides: Partial<UnmanagedPane> & { paneId: string }): UnmanagedPane {
  return { terminalId: null, cwd: '/home/u/Projects', state: 'idle', issueId: null, ...overrides };
}

function held(overrides: Partial<HeldResources>): HeldResources {
  return { issues: [], conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 0, ...overrides };
}

const fixLogin = agent({ paneId: 'w2:p1', agentId: 'conv-fix-login', conversation: { id: 7, name: 'fix-login', title: 'Fix login' } });

function groupToggle(name: string) {
  return within(screen.getByRole('group', { name })).getAllByRole('button')[0];
}

describe('AgentGroupsSection (PAN-5840)', () => {
  afterEach(() => openConversationRoute.mockClear());

  it('opens Conversations and collapses Finished and Terminal panes by default', () => {
    render(
      <AgentGroupsSection
        held={held({
          conversations: [fixLogin],
          finished: [agent({ paneId: 'w1:p3', issueId: 'PAN-1', role: 'work', state: 'done' })],
          unmanagedPanes: [pane({ paneId: 'w8G:p1' })],
        })}
        filter=""
        now={NOW}
      />,
    );
    expect(groupToggle('Conversations')).toHaveAttribute('aria-expanded', 'true');
    expect(groupToggle('Finished')).toHaveAttribute('aria-expanded', 'false');
    expect(groupToggle('Terminal panes with no agent')).toHaveAttribute('aria-expanded', 'false');
  });

  it('omits a group with no rows', () => {
    render(<AgentGroupsSection held={held({ conversations: [fixLogin] })} filter="" now={NOW} />);
    expect(screen.queryByRole('group', { name: 'Finished' })).toBeNull();
    expect(screen.queryByText('Finished')).toBeNull();
  });

  it('labels a conversation by its title and opens it by name', () => {
    render(<AgentGroupsSection held={held({ conversations: [fixLogin] })} filter="" now={NOW} />);
    expect(screen.getByText('Fix login')).toBeTruthy();
    expect(screen.queryByText('conv-fix-login')).toBeNull();
    expect(screen.queryByText('w2:p1')).toBeNull();
    expect(screen.getByText('~/Projects/overdeck')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }));
    expect(openConversationRoute).toHaveBeenCalledWith('fix-login');
  });

  it('leads a no-agent pane row with its cwd and shows the pane id second, with no close control', () => {
    const { container } = render(
      <AgentGroupsSection
        held={held({ unmanagedPanes: [pane({ paneId: 'w8G:p1', cwd: '/home/u/p/workspaces/feature-pan-12/src', issueId: 'PAN-12' })] })}
        filter=""
        now={NOW}
      />,
    );
    fireEvent.click(groupToggle('Terminal panes with no agent'));
    const row = container.querySelector('[data-row-id="pane:w8G:p1"]');
    const texts = [...(row?.querySelectorAll('span.block') ?? [])].map((el) => el.textContent);
    expect(texts).toEqual(['~/p/workspaces/feature-pan-12/src', 'w8G:p1']);
    expect(screen.getByRole('button', { name: 'PAN-12' }).closest('span')?.textContent).toBe('attributed to PAN-12');
    expect(screen.getByText('not measured')).toBeTruthy();
    for (const name of [/stop/i, /release session/i, /close pane/i]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows 10 finished rows, then all 11 after Show all 11', () => {
    const finished = Array.from({ length: 11 }, (_, index) =>
      agent({ paneId: `f${index}`, issueId: `PAN-${index}`, role: 'work', state: 'done' }));
    const { container } = render(<AgentGroupsSection held={held({ finished })} filter="" now={NOW} />);
    fireEvent.click(groupToggle('Finished'));
    expect(container.querySelectorAll('[data-row-id^="finished:"]')).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 11' }));
    expect(container.querySelectorAll('[data-row-id^="finished:"]')).toHaveLength(11);
  });

  // PAN-5845 WI-7: the actions open the resource action dialog through onAction.
  it('sends Stop on a conversation row as agent-stop for its pane', () => {
    const onAction = vi.fn();
    render(<AgentGroupsSection held={held({ conversations: [fixLogin] })} filter="" now={NOW} onAction={onAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onAction).toHaveBeenCalledWith([{ action: 'agent-stop', target: 'w2:p1' }]);
  });

  it('sends Release session on a finished row as agent-release for its pane', () => {
    const onAction = vi.fn();
    render(
      <AgentGroupsSection
        held={held({ finished: [agent({ paneId: 'w1:p3', issueId: 'PAN-1', role: 'review', state: 'done' })] })}
        filter=""
        now={NOW}
        onAction={onAction}
      />,
    );
    fireEvent.click(groupToggle('Finished'));
    fireEvent.click(screen.getByRole('button', { name: 'Release session' }));
    expect(onAction).toHaveBeenCalledWith([{ action: 'agent-release', target: 'w1:p3' }]);
  });

  it('offers Release all finished on the collapsed Finished group', () => {
    const onAction = vi.fn();
    render(
      <AgentGroupsSection
        held={held({ finished: [agent({ paneId: 'w1:p3', issueId: 'PAN-1', role: 'work', state: 'done' })] })}
        filter=""
        now={NOW}
        onAction={onAction}
      />,
    );
    expect(groupToggle('Finished')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Release all finished' }));
    expect(onAction).toHaveBeenCalledWith([{ action: 'finished-release-all' }]);
  });

  it('filters rows by conversation title', () => {
    const other = agent({ paneId: 'w3:p1', conversation: { id: 8, name: 'other', title: 'Other work' } });
    render(<AgentGroupsSection held={held({ conversations: [fixLogin, other] })} filter="login" now={NOW} />);
    expect(screen.getByText('Fix login')).toBeTruthy();
    expect(screen.queryByText('Other work')).toBeNull();
  });
});
